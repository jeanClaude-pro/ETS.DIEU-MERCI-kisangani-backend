// Runs the real routes, middleware and store over HTTP. Only the MongoDB
// collections are replaced, by the few operations the module uses.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

const User = require("../models/User");
const AuditLog = require("../models/AuditLog");
const Version = require("../models/ReceiptConfigVersion");
const State = require("../models/ReceiptConfigState");
const Logo = require("../models/ReceiptLogo");
const generateToken = require("../utils/genrateToken");
const rejectMongoOperators = require("../middleware/rejectMongoOperators");
const store = require("../utils/receiptConfigStore");
const { DEFAULT_RECEIPT_CONTENT } = require("../utils/receiptConfigModel");
const png = require("../utils/testPng");

const clone = (value) => structuredClone(value);
const db = { versions: [], state: null, logos: [], audits: [] };
const query = (get) => {
  const steps = { skip: 0, limit: Infinity, sort: null };
  const chain = {
    sort: (by) => { steps.sort = by; return chain; }, skip: (n) => { steps.skip = n; return chain; },
    limit: (n) => { steps.limit = n; return chain; }, select: () => chain,
    lean: async () => clone(get(steps)),
  };
  return chain;
};
const newestFirst = (rows) => [...rows].sort((a, b) => b.version - a.version);

Version.updateOne = async (filter, update) => {
  if (!db.versions.some((row) => row.version === filter.version)) db.versions.push(clone(update.$setOnInsert));
};
Version.findOne = (filter = {}) => query(() => newestFirst(db.versions).find((row) => Object.entries(filter).every(([key, value]) =>
  (key === "effectiveFrom" ? row.effectiveFrom <= value.$lte : (row[key] ?? null) === value))) ?? null);
Version.find = () => query(({ skip, limit }) => newestFirst(db.versions).slice(skip, skip + limit).map((row) => ({ ...row, content: undefined })));
Version.countDocuments = async () => db.versions.length;
Version.exists = async (filter) => db.versions.some((row) => row.version === filter.version);
Version.distinct = async () => db.versions.flatMap((row) => row.logoIds || []);
Version.create = async ([row]) => { db.versions.push({ createdAt: new Date(), contentOf: null, ...clone(row) }); };
State.updateOne = async (filter, update) => {
  if (update.$setOnInsert) { db.state ??= { _id: "main", ...clone(update.$setOnInsert) }; return {}; }
  const stale = db.state?.draft && db.state.draft.updatedAt < filter["draft.updatedAt"].$lt;
  if (stale) { db.state.draft = null; db.state.revision += 1; }
  return { modifiedCount: stale ? 1 : 0 };
};
State.findById = () => query(() => db.state);
State.findOneAndUpdate = (filter, update) => query(() => {
  if (db.state.revision !== filter.revision) return null;
  db.state = { ...db.state, ...clone(update.$set), revision: db.state.revision + 1 };
  return db.state;
});
Logo.findOneAndUpdate = async (filter, update) => {
  let logo = db.logos.find((row) => row.hash === filter.hash);
  if (!logo) { logo = { _id: String(db.logos.length + 1).padStart(24, "a"), hash: filter.hash, ...update.$setOnInsert }; db.logos.push(logo); }
  Object.assign(logo, update.$set);
  return logo;
};
Logo.updateMany = async (filter) => ({ matchedCount: db.logos.filter((row) => filter._id.$in.includes(row._id)).length });
Logo.find = (filter) => ({ lean: async () => db.logos.filter((row) => filter._id.$in.includes(row._id)) });
Logo.deleteMany = async (filter) => {
  const before = db.logos.length;
  db.logos = db.logos.filter((row) => filter._id.$nin.includes(row._id) || row.lastUsedAt >= filter.lastUsedAt.$lt);
  return { deletedCount: before - db.logos.length };
};
AuditLog.create = async (entry) => { db.audits.push(entry); };
mongoose.startSession = async () => ({ withTransaction: (fn) => fn(), endSession: async () => {} });
Object.defineProperty(mongoose.connection, "readyState", { value: 1, configurable: true });

const USERS = {
  admin: { role: "admin" }, admin2: { role: "admin" }, manager: { role: "manager" }, inventory: { role: "inventory_manager" },
  cashier: { role: "cashier_supervisor", regionScope: "Bbbb" }, staff: { role: "staff" },
  shareholder: { role: "shareholder", regionScope: "Cnnn" }, clientsOnly: { role: "staff", modulePermissions: ["customers"] },
};
const idOf = (name) => String(Object.keys(USERS).indexOf(name) + 1).padStart(24, "0");
User.findById = (id) => ({ select: async () => {
  const name = Object.keys(USERS).find((key) => idOf(key) === id);
  return name ? { _id: id, username: name, isActive: true, status: "active", tokenVersion: 0, ...USERS[name] } : null;
} });

let server;
let origin;
test.before(async () => {
  const app = express();
  app.use(express.json({ limit: "100kb" }), rejectMongoOperators);
  app.use("/api/receipt-config", require("./receiptConfig"));
  app.use(require("../middleware/errorHandler").errorHandler);
  server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  origin = `http://127.0.0.1:${server.address().port}/api/receipt-config`;
});
test.after(() => server.close());
test.beforeEach(async () => {
  Object.assign(db, { versions: [], state: null, logos: [], audits: [] });
  await store.ensureInitialReceiptConfig();
});

async function call(user, method, path, body) {
  const raw = Buffer.isBuffer(body);
  const response = await fetch(origin + path, {
    method,
    headers: {
      ...(user && { Authorization: `Bearer ${generateToken({ _id: idOf(user), tokenVersion: 0 })}` }),
      ...(body && { "Content-Type": raw ? "image/png" : "application/json" }),
    },
    ...(body && { body: raw ? body : JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}
const withPhone = (value, content = DEFAULT_RECEIPT_CONTENT) => {
  const next = clone(content);
  next.header.find((row) => row.id === "phone").value = value;
  return next;
};
async function publish(content, user = "admin") {
  const { body } = await call(user, "GET", "/admin");
  const draft = await call(user, "PUT", "/admin/draft", { content, revision: body.revision });
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  return call(user, "POST", "/admin/publish", { revision: draft.body.revision });
}
const currentPhone = async (user = "manager") => (await call(user, "GET", "/current")).body.content.header.find((row) => row.id === "phone").value;

test("initialization records the original receipt once and never overwrites settings", async () => {
  assert.equal((await call("admin", "GET", "/admin")).body.published.version, 1);
  await publish(withPhone("+243 999 000 111"));
  await store.ensureInitialReceiptConfig();
  await store.ensureInitialReceiptConfig();
  assert.equal(db.versions.length, 2);
  assert.equal(await currentPhone(), "+243 999 000 111");
});

test("administration is refused to every role except admin", async () => {
  const requests = [
    ["GET", "/admin"], ["PUT", "/admin/draft", { content: DEFAULT_RECEIPT_CONTENT, revision: 1 }], ["POST", "/admin/draft/discard", { revision: 1 }],
    ["POST", "/admin/publish", { revision: 1 }], ["POST", "/admin/restore", { version: 1, revision: 1 }],
    ["GET", "/admin/versions"], ["GET", "/admin/versions/1"], ["POST", "/admin/logo", png(32, 32)],
  ];
  for (const user of ["manager", "inventory", "cashier", "staff", "shareholder"]) {
    for (const [method, path, body] of requests) assert.equal((await call(user, method, path, body)).status, 403, `${user} ${path}`);
  }
  for (const [method, path, body] of requests) assert.equal((await call(null, method, path, body)).status, 401);
  assert.equal(db.state.revision, 1);
  assert.equal(db.audits.length, 0);
});

test("printing users read the published settings only", async () => {
  await call("admin", "PUT", "/admin/draft", { content: withPhone("+243 555 555 555"), revision: 1 });
  for (const user of ["manager", "inventory", "cashier", "staff", "shareholder"]) {
    const { status, body } = await call(user, "GET", "/current");
    assert.equal(status, 200, user);
    assert.deepEqual(Object.keys(body).sort(), ["audience", "content", "effectiveFrom", "logos", "version"]);
    assert.doesNotMatch(JSON.stringify(body), /555 555/);
  }
  assert.equal((await call(null, "GET", "/current")).status, 401);
  assert.equal((await call("clientsOnly", "GET", "/current")).status, 403);
});

test("each region-limited account receives its own region only", async () => {
  const content = clone(DEFAULT_RECEIPT_CONTENT);
  content.regions.Bbbb.push({ lineId: "phone", label: "Tél.", value: "+243 111 111 111", visible: true });
  content.regions.Cnnn.push({ lineId: "phone", label: "Tel", value: "+86 222 222 222", visible: true });
  assert.equal((await publish(content)).status, 200);
  const cashier = JSON.stringify((await call("cashier", "GET", "/current")).body);
  assert.match(cashier, /111 111/); assert.doesNotMatch(cashier, /222 222/);
  const history = JSON.stringify((await call("shareholder", "GET", "/versions/2")).body);
  assert.match(history, /222 222/); assert.doesNotMatch(history, /111 111/);
});

test("a device holding the live version gets a short answer", async () => {
  assert.deepEqual((await call("manager", "GET", "/current?known=1&audience=all")).body, { version: 1, unchanged: true });
  assert.ok((await call("cashier", "GET", "/current?known=1&audience=all")).body.content);
});

test("a draft stays private until published, then new receipts use it", async () => {
  const draft = await call("admin", "PUT", "/admin/draft", { content: withPhone("+243 700 000 000"), revision: 1 });
  assert.equal(await currentPhone(), "+243 839 336 794");
  assert.equal(db.versions.length, 1);
  const published = await call("admin", "POST", "/admin/publish", { revision: draft.body.revision });
  assert.equal(published.body.published.version, 2);
  assert.equal(published.body.draft, null);
  assert.equal(await currentPhone(), "+243 700 000 000");
  const old = await call("staff", "GET", "/versions/1");
  assert.equal(old.body.content.header.find((row) => row.id === "phone").value, "+243 839 336 794");
});

test("two administrators cannot overwrite each other", async () => {
  const first = await call("admin", "PUT", "/admin/draft", { content: withPhone("+243 100 000 000"), revision: 1 });
  const second = await call("admin2", "PUT", "/admin/draft", { content: withPhone("+243 200 000 000"), revision: 1 });
  assert.equal(second.status, 409);
  assert.equal(second.body.code, "REVISION_CONFLICT");
  const results = await Promise.all(["admin", "admin2"].map((user) => call(user, "POST", "/admin/publish", { revision: first.body.revision })));
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  assert.equal(db.versions.length, 2);
});

test("identical configurations are not published again; an older content is referenced, not copied", async () => {
  const same = await publish(clone(DEFAULT_RECEIPT_CONTENT));
  assert.equal(same.status, 409);
  assert.equal(same.body.code, "NO_CHANGES");
  await publish(withPhone("+243 300 000 000"));
  const state = await call("admin", "GET", "/admin");
  const restored = await call("admin", "POST", "/admin/restore", { version: 1, revision: state.body.revision });
  assert.equal(await currentPhone(), "+243 300 000 000", "restoring only fills the draft");
  assert.equal((await call("admin", "POST", "/admin/publish", { revision: restored.body.revision })).status, 200);
  assert.equal(db.versions[2].content, null);
  assert.equal(db.versions[2].contentOf, 1);
  assert.equal(await currentPhone(), "+243 839 336 794");
});

test("invalid content, unknown properties and operators are refused", async () => {
  const hostile = withPhone("+243 839 336 794");
  hostile.footer[0].value = "<img src=x onerror=alert(1)>";
  const xss = await call("admin", "PUT", "/admin/draft", { content: hostile, revision: 1 });
  assert.equal(xss.status, 400);
  assert.equal(xss.body.errors[0].path, "thankYou.value");
  for (const body of [
    { content: DEFAULT_RECEIPT_CONTENT, revision: 1, publishedVersion: 9 }, { content: DEFAULT_RECEIPT_CONTENT, revision: { $gt: 0 } },
    { content: DEFAULT_RECEIPT_CONTENT }, { content: { ...DEFAULT_RECEIPT_CONTENT, $where: "1" }, revision: 1 },
  ]) assert.equal((await call("admin", "PUT", "/admin/draft", body)).status, 400);
  assert.equal((await call("admin", "POST", "/admin/publish", { revision: 1 })).body.code, "NO_DRAFT");
  assert.equal(db.state.revision, 1);
});

test("discarding a draft and history pagination", async () => {
  const draft = await call("admin", "PUT", "/admin/draft", { content: withPhone("+243 400 000 000"), revision: 1 });
  assert.equal((await call("admin", "POST", "/admin/draft/discard", { revision: draft.body.revision })).body.draft, null);
  for (let i = 1; i <= 4; i += 1) await publish(withPhone(`+243 50${i} 000 000`));
  const page = (await call("admin", "GET", "/admin/versions?limit=2&page=2")).body;
  assert.deepEqual(page.versions.map((row) => row.version), [3, 2]);
  assert.equal(page.pagination.totalPages, 3);
  assert.equal(page.versions[0].content, undefined);
  assert.equal(page.versions[0].publishedBy, "admin");
});

test("documents without a reference use the version in service at their date", async () => {
  await publish(withPhone("+243 600 000 000"));
  assert.equal((await call("staff", "GET", "/effective?at=2025-01-01T00:00:00.000Z")).body.version, 1);
  assert.equal((await call("staff", "GET", `/effective?at=${new Date(Date.now() + 1000).toISOString()}`)).body.version, 2);
  assert.equal((await call("staff", "GET", "/effective?at=hier")).status, 400);
  assert.equal((await call("staff", "GET", "/versions/99")).status, 404);
});

test("logos: checked, stored once, required by drafts, kept while a version uses them", async () => {
  assert.equal((await call("admin", "POST", "/admin/logo", Buffer.from("<svg onload=alert(1)>".padEnd(80)))).status, 400);
  const logo = (await call("admin", "POST", "/admin/logo", png(64, 32))).body;
  assert.equal((await call("admin", "POST", "/admin/logo", png(64, 32))).body.id, logo.id);
  await call("admin", "POST", "/admin/logo", png(48, 48));
  assert.equal(db.logos.length, 2);
  const content = clone(DEFAULT_RECEIPT_CONTENT);
  content.header.unshift({ ...content.header[1], id: "logo", type: "logo", value: "f".repeat(24) });
  assert.equal((await call("admin", "PUT", "/admin/draft", { content, revision: 1 })).status, 400);
  content.header[0].value = logo.id;
  assert.equal((await publish(content)).status, 200);
  assert.match((await call("staff", "GET", "/current")).body.logos[0].dataUrl, /^data:image\/png;base64,/);
  await publish(clone(DEFAULT_RECEIPT_CONTENT));
  await store.cleanupReceiptConfig(Date.now() + 30 * 86400000);
  assert.deepEqual(db.logos.map((row) => row._id), [logo.id], "only the never-published logo is removed");
});

test("abandoned drafts expire; published versions stay", async () => {
  await call("admin", "PUT", "/admin/draft", { content: withPhone("+243 800 000 000"), revision: 1 });
  assert.equal((await store.cleanupReceiptConfig(Date.now() + 10 * 86400000)).drafts, 0);
  assert.equal((await store.cleanupReceiptConfig(Date.now() + 91 * 86400000)).drafts, 1);
  assert.equal(db.versions.length, 1);
});

test("the audit log names who changed what, without copying the configuration", async () => {
  const content = withPhone("+243 900 000 000");
  content.regions.Cnnn.push({ lineId: "phone", label: "", value: "+86 100 200 300", visible: true });
  await publish(content);
  assert.deepEqual(db.audits.map((entry) => entry.action), ["receipt_config.draft_saved", "receipt_config.region_changed", "receipt_config.published"]);
  const last = db.audits.at(-1);
  assert.equal(last.actor.username, "admin");
  assert.deepEqual(last.meta.changedFields, ["phone", "Cnnn.phone"]);
  assert.deepEqual([last.meta.previousVersion, last.meta.newVersion], [1, 2]);
  assert.doesNotMatch(JSON.stringify(db.audits), /900 000 000|Makiso/);
});

test("sale references: online uses the live version, offline keeps the printed one", async () => {
  await publish(withPhone("+243 123 456 789"));
  const items = [{ regionCode: "Bbbb" }];
  assert.deepEqual(await store.receiptConfigForSale({ submitted: 1, origin: "online", items }), { reference: { version: 2, scope: "Bbbb" } });
  assert.deepEqual(await store.receiptConfigForSale({ submitted: 1, origin: "offline", items }), { reference: { version: 1, scope: "Bbbb" } });
  for (const submitted of [99, 0, -1, "2", { $gt: 0 }, null, 1.5]) {
    assert.deepEqual(await store.receiptConfigForSale({ submitted, origin: "offline", items }), { reference: undefined, rejected: true });
  }
  assert.deepEqual(await store.receiptConfigForSale({ submitted: undefined, origin: "online", items }), { reference: undefined });
});
