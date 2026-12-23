// Database side of the receipt configuration: initialization, publishing,
// and the reference stamped on each sale.
const crypto = require("node:crypto");
const mongoose = require("mongoose");
const Version = require("../models/ReceiptConfigVersion");
const State = require("../models/ReceiptConfigState");
const Logo = require("../models/ReceiptLogo");
const {
  DEFAULT_RECEIPT_CONTENT, LIMITS, ReceiptConfigError, contentHash, normalizeContent, scopeForItems, logoIdsOf, describeChanges,
} = require("./receiptConfigModel");

const STATE_ID = "main";
const DRAFT_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const LOGO_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

const conflict = () => new ReceiptConfigError(
  "Un autre administrateur a modifié la configuration entre-temps. Rechargez-la avant de continuer.",
  [], { status: 409, code: "REVISION_CONFLICT" },
);

/**
 * Records the receipt exactly as it was hard-coded as version 1. Insert-only
 * ($setOnInsert): restarts and deployments never touch saved settings.
 */
async function ensureInitialReceiptConfig() {
  await Version.updateOne({ version: 1 }, { $setOnInsert: {
    version: 1,
    schemaVersion: DEFAULT_RECEIPT_CONTENT.schemaVersion,
    source: "initial",
    effectiveFrom: new Date(0),
    hash: contentHash(DEFAULT_RECEIPT_CONTENT),
    content: DEFAULT_RECEIPT_CONTENT,
    contentOf: null,
    logoIds: [],
    scopes: ["general"],
    changedFields: [],
  } }, { upsert: true });
  await State.updateOne({ _id: STATE_ID }, { $setOnInsert: { publishedVersion: 1, revision: 1, draft: null } }, { upsert: true });
}

async function getState() {
  const state = await State.findById(STATE_ID).lean();
  if (state) return state;
  await ensureInitialReceiptConfig();
  return State.findById(STATE_ID).lean();
}

/** A published version with its content, or null when it doesn't exist. */
async function getVersion(version) {
  if (!Number.isInteger(version) || version < 1) return null;
  const found = await Version.findOne({ version }).lean();
  if (!found || found.content) return found;
  const holder = await Version.findOne({ version: found.contentOf }).select("content").lean();
  return holder ? { ...found, content: holder.content } : null;
}

async function getVersionEffectiveAt(date) {
  const found = await Version.findOne({ effectiveFrom: { $lte: date } }).sort({ effectiveFrom: -1, version: -1 }).select("version").lean();
  return getVersion(found?.version ?? 1);
}

function parseContent(input) {
  if (JSON.stringify(input ?? null).length > LIMITS.draftBytes) throw new ReceiptConfigError("Configuration trop volumineuse.");
  const { content, errors } = normalizeContent(input);
  if (errors.length) throw new ReceiptConfigError("Certaines informations doivent être corrigées.", errors);
  return content;
}

async function assertLogosExist(content) {
  const ids = logoIdsOf(content);
  if (!ids.length) return;
  const { matchedCount } = await Logo.updateMany({ _id: { $in: ids } }, { $set: { lastUsedAt: new Date() } });
  if (matchedCount !== ids.length) {
    throw new ReceiptConfigError("Logo introuvable. Importez-le de nouveau.", [{ path: "logo.value", message: "Logo introuvable." }]);
  }
}

async function writeState(revision, set, session) {
  if (!Number.isInteger(revision)) throw new ReceiptConfigError("Révision manquante.");
  const updated = await State.findOneAndUpdate(
    { _id: STATE_ID, revision }, { $set: set, $inc: { revision: 1 } }, { new: true, ...(session && { session }) },
  ).lean();
  if (!updated) throw conflict();
  return updated;
}

async function saveDraft({ content: input, revision, username }) {
  const content = parseContent(input);
  await assertLogosExist(content);
  const before = await getState();
  const published = await getVersion(before.publishedVersion);
  const previous = before.draft?.content || published.content;
  const state = await writeState(revision, {
    draft: { content, basedOn: before.publishedVersion, updatedAt: new Date(), updatedBy: username || null },
  });
  return { state, changes: describeChanges(previous, content), publishedVersion: before.publishedVersion };
}

async function discardDraft({ revision }) {
  await getState();
  return writeState(revision, { draft: null });
}

/** Turns the saved draft into the next immutable version. */
async function publishDraft({ revision, user }) {
  const before = await getState();
  if (before.revision !== revision) throw conflict();
  if (!before.draft) throw new ReceiptConfigError("Aucun brouillon à publier.", [], { status: 409, code: "NO_DRAFT" });
  const content = parseContent(before.draft.content);
  await assertLogosExist(content);
  const current = await getVersion(before.publishedVersion);
  const hash = contentHash(content);
  if (hash === current.hash) {
    throw new ReceiptConfigError("Aucune modification à publier : le brouillon est identique à la version en service.", [], { status: 409, code: "NO_CHANGES" });
  }
  const [latest, same] = await Promise.all([
    Version.findOne().sort({ version: -1 }).select("version").lean(),
    Version.findOne({ hash, contentOf: null }).select("version").lean(),
  ]);
  const version = latest.version + 1;
  const changes = describeChanges(current.content, content);
  const session = await mongoose.startSession();
  let state;
  try {
    await session.withTransaction(async () => {
      // The revision check comes first: only one publisher gets past it.
      state = await writeState(revision, { publishedVersion: version, draft: null }, session);
      await Version.create([{
        version,
        schemaVersion: content.schemaVersion,
        effectiveFrom: new Date(),
        hash,
        content: same ? null : content,
        contentOf: same ? same.version : null,
        logoIds: logoIdsOf(content),
        scopes: changes.scopes,
        changedFields: changes.fields,
        draftedBy: before.draft.updatedBy,
        publishedBy: { id: user?._id || null, username: user?.username || null },
      }], { session });
    });
  } catch (error) {
    if (error?.code === 11000) throw conflict();
    throw error;
  } finally {
    await session.endSession();
  }
  return { state, version, previousVersion: before.publishedVersion, changes };
}

/** Copies an earlier version into the draft; nothing is printed with it until published. */
async function restoreToDraft({ version, revision, username }) {
  const source = await getVersion(version);
  if (!source) throw new ReceiptConfigError("Version introuvable.", [], { status: 404, code: "UNKNOWN_VERSION" });
  return saveDraft({ content: source.content, revision, username });
}

async function storeLogo({ buffer, info, username }) {
  const hash = crypto.createHash("sha256").update(buffer).digest("hex");
  const logo = await Logo.findOneAndUpdate(
    { hash },
    {
      $set: { lastUsedAt: new Date() },
      $setOnInsert: { ...info, bytes: buffer.length, data: buffer, uploadedBy: username || null },
    },
    { new: true, upsert: true, setDefaultsOnInsert: true },
  );
  return publicLogo(logo);
}

function publicLogo(logo) {
  const data = Buffer.isBuffer(logo.data) ? logo.data : Buffer.from(logo.data.buffer);
  return {
    id: String(logo._id), width: logo.width, height: logo.height, bytes: logo.bytes,
    dataUrl: `data:${logo.contentType};base64,${data.toString("base64")}`,
  };
}

async function getLogos(ids) {
  if (!ids.length) return [];
  return (await Logo.find({ _id: { $in: ids } }).lean()).map(publicLogo);
}

/**
 * The { version, scope } reference stored on a new sale.
 *  - submitted undefined: an app build that predates this module printed the
 *    original receipt, so nothing is recorded (read as version 1).
 *  - online: always the version in service now.
 *  - offline: exactly the version the device printed with, if it is a real
 *    published one; an unknown number is never replaced by a guess.
 */
async function receiptConfigForSale({ submitted, origin, items }) {
  if (submitted === undefined) return { reference: undefined };
  const scope = scopeForItems(items);
  if (origin !== "offline") return { reference: { version: (await getState()).publishedVersion, scope } };
  if (Number.isInteger(submitted) && submitted >= 1 && await Version.exists({ version: submitted })) {
    return { reference: { version: submitted, scope } };
  }
  return { reference: undefined, rejected: true };
}

/** Startup housekeeping. Published versions and their logos are never removed. */
async function cleanupReceiptConfig(now = Date.now()) {
  const expired = await State.updateOne(
    { _id: STATE_ID, "draft.updatedAt": { $lt: new Date(now - DRAFT_MAX_AGE_MS) } },
    { $set: { draft: null }, $inc: { revision: 1 } },
  );
  const [used, state] = await Promise.all([Version.distinct("logoIds"), State.findById(STATE_ID).lean()]);
  const keep = [...new Set([...used, ...(state?.draft ? logoIdsOf(state.draft.content) : [])])];
  const removed = await Logo.deleteMany({ _id: { $nin: keep }, lastUsedAt: { $lt: new Date(now - LOGO_GRACE_MS) } });
  return { drafts: expired.modifiedCount || 0, logos: removed.deletedCount || 0 };
}

module.exports = {
  ensureInitialReceiptConfig, getState, getVersion, getVersionEffectiveAt, saveDraft, discardDraft, publishDraft,
  restoreToDraft, storeLogo, getLogos, receiptConfigForSale, cleanupReceiptConfig,
};
