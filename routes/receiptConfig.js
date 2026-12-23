// Receipt configuration API.
//  - /current, /versions/:version, /effective: what an authorized cashier's
//    device needs to print. Published settings only, limited to the
//    account's region, without authors, drafts or history.
//  - /admin/*: role "admin" only.
const express = require("express");
const rateLimit = require("express-rate-limit");
const Version = require("../models/ReceiptConfigVersion");
const authMiddleware = require("../middleware/auth");
const requireRole = require("../middleware/requireRole");
const requireModulePermission = require("../middleware/requireModulePermission");
const { parsePagination } = require("../utils/reportingDate");
const { audit } = require("../utils/audit");
const { ReceiptConfigError, projectContent, logoIdsOf } = require("../utils/receiptConfigModel");
const store = require("../utils/receiptConfigStore");
const { MAX_LOGO_BYTES, inspectLogo } = require("../utils/receiptLogo");

const router = express.Router();

const limiter = (limit) => rateLimit({
  windowMs: 15 * 60 * 1000,
  limit,
  // Per account, not per address: a whole shop shares one public IP.
  keyGenerator: (req) => `user:${req.user.id}`,
  standardHeaders: false,
  legacyHeaders: false,
  message: { error: "Trop de requêtes, réessayez plus tard.", message: "Trop de requêtes, réessayez plus tard.", code: "RATE_LIMITED" },
});

const PRINTING_MODULES = ["pos", "sales", "sync", "scanner", "entry", "entryhistory", "sortie", "sortiehistory"];
const canPrint = [authMiddleware, requireModulePermission(PRINTING_MODULES), limiter(600)];
const adminOnly = [authMiddleware, requireRole("admin")];
const adminWrite = [...adminOnly, limiter(200)];

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error instanceof ReceiptConfigError) {
      return res.status(error.status).json({ error: error.message, message: error.message, code: error.code, errors: error.errors });
    }
    console.error("Receipt configuration error:", error?.name, error?.message);
    return res.status(500).json({ error: "Opération impossible pour le moment.", message: "Opération impossible pour le moment.", code: "SERVER_ERROR" });
  }
};

const badRequest = (message) => new ReceiptConfigError(message);
const onlyKeys = (body, allowed) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Requête invalide.");
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length) throw badRequest("Champ non pris en charge.");
  return body;
};
const versionNumber = (raw) => (/^\d{1,9}$/.test(String(raw)) ? Number(raw) : 0);
const audienceOf = (req) => req.regionScope || "all";

async function operationalPayload(req, version) {
  const content = projectContent(version.content, req.regionScope);
  return {
    version: version.version,
    effectiveFrom: version.effectiveFrom,
    audience: audienceOf(req),
    content,
    logos: await store.getLogos(logoIdsOf(content)),
  };
}

/* ---------- Printing ---------- */

// ?known=<version>&audience=<scope>: answers "unchanged" without content
// when the device already holds the live version for the same audience.
router.get("/current", ...canPrint, handle(async (req, res) => {
  const state = await store.getState();
  if (versionNumber(req.query.known) === state.publishedVersion && req.query.audience === audienceOf(req)) {
    return res.json({ version: state.publishedVersion, unchanged: true });
  }
  return res.json(await operationalPayload(req, await store.getVersion(state.publishedVersion)));
}));

router.get("/versions/:version", ...canPrint, handle(async (req, res) => {
  const version = await store.getVersion(versionNumber(req.params.version));
  if (!version) throw new ReceiptConfigError("Version introuvable.", [], { status: 404, code: "UNKNOWN_VERSION" });
  res.json(await operationalPayload(req, version));
}));

// Cash entries and vouchers carry no reference: their configuration is the
// one that was in service at the time of the document.
router.get("/effective", ...canPrint, handle(async (req, res) => {
  const at = new Date(typeof req.query.at === "string" ? req.query.at : NaN);
  if (Number.isNaN(at.getTime())) throw badRequest("Date invalide.");
  res.json(await operationalPayload(req, await store.getVersionEffectiveAt(at)));
}));

/* ---------- Administration ---------- */

const versionSummary = (version) => ({
  version: version.version,
  schemaVersion: version.schemaVersion,
  source: version.source,
  scopes: version.scopes || [],
  changedFields: version.changedFields || [],
  sameAs: version.contentOf ?? null,
  createdAt: version.createdAt,
  publishedAt: version.source === "initial" ? null : version.effectiveFrom,
  createdBy: version.draftedBy,
  publishedBy: version.publishedBy?.username || null,
});

async function adminPayload(state) {
  const published = await store.getVersion(state.publishedVersion);
  const ids = new Set([...logoIdsOf(published.content), ...(state.draft ? logoIdsOf(state.draft.content) : [])]);
  return {
    revision: state.revision,
    published: { ...versionSummary(published), content: published.content },
    draft: state.draft,
    logos: await store.getLogos([...ids]),
  };
}

const auditChanges = async (req, action, { changes, version, previousVersion = null }) => {
  const entry = { targetType: "ReceiptConfig", targetId: "main", meta: { scopes: changes.scopes, changedFields: changes.fields, previousVersion, newVersion: version } };
  await audit(req, action, entry);
  if (action !== "receipt_config.draft_saved") return;
  if (changes.scopes.some((scope) => scope !== "general")) await audit(req, "receipt_config.region_changed", entry);
  if (changes.fields.some((field) => field === "logo" || field.endsWith(".logo"))) await audit(req, "receipt_config.logo_changed", entry);
};

router.get("/admin", ...adminOnly, handle(async (req, res) => {
  res.json(await adminPayload(await store.getState()));
}));

router.put("/admin/draft", ...adminWrite, handle(async (req, res) => {
  const { content, revision } = onlyKeys(req.body, ["content", "revision"]);
  const result = await store.saveDraft({ content, revision, username: req.user.username });
  if (result.changes.fields.length) await auditChanges(req, "receipt_config.draft_saved", { changes: result.changes, version: null, previousVersion: result.publishedVersion });
  res.json(await adminPayload(result.state));
}));

router.post("/admin/draft/discard", ...adminWrite, handle(async (req, res) => {
  const { revision } = onlyKeys(req.body, ["revision"]);
  const state = await store.discardDraft({ revision });
  await audit(req, "receipt_config.draft_discarded", { targetType: "ReceiptConfig", targetId: "main", meta: { publishedVersion: state.publishedVersion } });
  res.json(await adminPayload(state));
}));

router.post("/admin/publish", ...adminWrite, handle(async (req, res) => {
  const { revision } = onlyKeys(req.body, ["revision"]);
  const result = await store.publishDraft({ revision, user: req.user });
  await auditChanges(req, "receipt_config.published", result);
  res.json(await adminPayload(result.state));
}));

// Restoring (or resetting to the original, version 1) fills the draft only.
router.post("/admin/restore", ...adminWrite, handle(async (req, res) => {
  const { version, revision } = onlyKeys(req.body, ["version", "revision"]);
  const result = await store.restoreToDraft({ version, revision, username: req.user.username });
  await auditChanges(req, version === 1 ? "receipt_config.reset" : "receipt_config.restored", {
    changes: result.changes, version, previousVersion: result.publishedVersion,
  });
  res.json(await adminPayload(result.state));
}));

router.get("/admin/versions", ...adminOnly, handle(async (req, res) => {
  const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 10, maxLimit: 50 });
  await store.getState();
  const [rows, total] = await Promise.all([
    Version.find().sort({ version: -1 }).skip(skip).limit(limit).select("-content -logoIds").lean(),
    Version.countDocuments(),
  ]);
  res.json({ versions: rows.map(versionSummary), pagination: { totalRecords: total, totalPages: Math.ceil(total / limit), currentPage: page, limit } });
}));

router.get("/admin/versions/:version", ...adminOnly, handle(async (req, res) => {
  const version = await store.getVersion(versionNumber(req.params.version));
  if (!version) throw new ReceiptConfigError("Version introuvable.", [], { status: 404, code: "UNKNOWN_VERSION" });
  res.json({ ...versionSummary(version), content: version.content, logos: await store.getLogos(logoIdsOf(version.content)) });
}));

// The raw image is the request body. It is only stored; it appears on
// receipts once a draft uses it and is published.
router.post("/admin/logo", ...adminWrite,
  express.raw({ type: ["image/png", "image/jpeg", "image/webp"], limit: MAX_LOGO_BYTES + 1024 }),
  handle(async (req, res) => {
    const info = inspectLogo(req.body);
    if (info.error) throw badRequest(info.error);
    const logo = await store.storeLogo({ buffer: req.body, info, username: req.user.username });
    await audit(req, "receipt_config.logo_uploaded", { targetType: "ReceiptLogo", targetId: logo.id, meta: { width: logo.width, height: logo.height, bytes: logo.bytes } });
    res.status(201).json(logo);
  }));

module.exports = router;
module.exports.operationalPayload = operationalPayload;
