const test = require("node:test");
const assert = require("node:assert/strict");
const m = require("./receiptConfigModel");

const clone = (value) => JSON.parse(JSON.stringify(value));
const base = () => clone(m.DEFAULT_RECEIPT_CONTENT);
const find = (content, id) => [...content.header, ...content.footer].find((row) => row.id === id);
const custom = (id, value, extra = {}) => ({
  id, type: "custom", label: "", value, visible: true, onStub: false, align: "center",
  bold: false, uppercase: false, size: "normal", joinPrevious: false, ...extra,
});
const errorsOf = (content) => m.normalizeContent(content).errors;

test("the initial configuration is the original receipt, unchanged on both projects", () => {
  // Same constant as client/src/services/receiptConfig/model.test.ts.
  assert.equal(m.contentHash(m.DEFAULT_RECEIPT_CONTENT), "824a5d601326303af31d54dc8eda400be7d31c5c332316802595405d7c501c07");
  assert.deepEqual(errorsOf(base()), []);
  assert.equal(find(base(), "businessName").value, "Boutique C'EST DIEU QUI PARTAGE");
});

test("header and footer edits, order, visibility and custom fields are kept", () => {
  const content = base();
  find(content, "phone").value = "+243 990 000 111";
  find(content, "rccm").visible = false;
  content.header.reverse();
  content.footer.push(custom("custom-ab12", "Ligne 1\nLigne 2", { label: "Service clientèle :", align: "left", bold: true }));
  const result = m.normalizeContent(content);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.content.header.map((row) => row.id), ["rccm", "phone", "addressPrimary", "businessName"]);
  const printed = m.resolveLines(result.content, "general");
  assert.deepEqual(printed.header.map((row) => row.id), ["phone", "addressPrimary", "businessName"]);
  assert.equal(printed.footer.at(-1).value, "Ligne 1\nLigne 2");
});

test("HTML, scripts, CSS and unknown or oversized values are refused", () => {
  for (const value of ["<script>alert(1)</script>", "<b>gras</b>", "< img src=x onerror=1>", "javascript:alert(1)", "&lt;b&gt;", "x".repeat(121)]) {
    const content = base();
    find(content, "addressPrimary").value = value;
    assert.ok(errorsOf(content).length, value);
  }
  const cases = [
    (c) => { c.css = "body{display:none}"; },
    (c) => { c.header[0].style = "display:none"; },
    (c) => { c.header[0].size = "200px"; },
    (c) => { c.header[0].align = "justify"; },
    (c) => { c.header[0].visible = "yes"; },
    (c) => { c.header[0].type = "total"; },
    (c) => { c.header.push(clone(c.header[0])); },
    (c) => { c.header.push(custom("total", "x")); },
    (c) => { c.schemaVersion = 2; },
    (c) => { c.regions.Bbbb.push({ lineId: "inconnu", label: "", value: "x", visible: true }); },
    (c) => { c.regions.France = []; },
    (c) => { c.header = "x"; },
    (c) => { c.header[2].value = { $gt: "" }; },
  ];
  for (const [index, change] of cases.entries()) {
    const content = base();
    change(content);
    assert.ok(errorsOf(content).length, `case ${index}`);
  }
  assert.ok(errorsOf(null).length);
  assert.ok(errorsOf([]).length);
});

test("ordinary French text with symbols is accepted; invisible characters are removed", () => {
  const content = base();
  find(content, "addressPrimary").value = "  Av. n° 5 & 6,\u202e «Makiso» – prix < 10 $\u200b ";
  const result = m.normalizeContent(content);
  assert.deepEqual(result.errors, []);
  assert.equal(find(result.content, "addressPrimary").value, "Av. n° 5 & 6, «Makiso» – prix < 10 $");
});

test("contact formats and the number of custom fields are limited", () => {
  const content = base();
  content.header.push({ ...custom("email", "pas-un-email"), type: "email" }, { ...custom("website", "pas un site"), type: "website" });
  find(content, "phone").value = "appelez-moi";
  assert.deepEqual(errorsOf(content).map((error) => error.path), ["phone.value", "email.value", "website.value"]);
  const many = base();
  for (let i = 0; i < 11; i += 1) many.footer.push(custom(`custom-000${i}`, `Texte ${i}`));
  assert.ok(errorsOf(many).some((error) => error.path === "custom"));
});

test("a receipt can never lose the shop's name, in any region", () => {
  const content = base();
  find(content, "businessName").visible = false;
  assert.equal(errorsOf(content)[0].path, "businessName");
  const regional = base();
  regional.regions.Cnnn.push({ lineId: "businessName", label: "", value: "", visible: false });
  assert.equal(errorsOf(regional)[0].path, "Cnnn.businessName");
});

test("regions override chosen fields and inherit the rest", () => {
  const content = base();
  content.regions.Cnnn.push({ lineId: "phone", label: "Tel", value: "+86 20 1234 5678", visible: true });
  const { content: saved, errors } = m.normalizeContent(content);
  assert.deepEqual(errors, []);
  const value = (scope, id) => m.resolveLines(saved, scope).header.find((row) => row.id === id).value;
  assert.equal(value("Cnnn", "phone"), "+86 20 1234 5678");
  assert.equal(value("Bbbb", "phone"), "+243 839 336 794");
  assert.equal(value("general", "phone"), "+243 839 336 794");
  assert.equal(value("Cnnn", "businessName"), value("general", "businessName"));
});

test("scope: one region uses its own configuration, a mixed sale the general one", () => {
  const items = (...codes) => codes.map((regionCode) => ({ regionCode }));
  assert.equal(m.scopeForItems(items("Bbbb", "Bbbb")), "Bbbb");
  assert.equal(m.scopeForItems(items("Cnnn")), "Cnnn");
  assert.equal(m.scopeForItems(items("Bbbb", "Cnnn")), "general");
  assert.equal(m.scopeForItems(items("Bbbb", undefined)), "general");
  assert.equal(m.scopeForItems([]), "general");
});

test("a region-limited account never receives the other region's settings or hidden text", () => {
  const content = base();
  content.header.push(custom("custom-cn01", "", { visible: false }));
  content.regions.Cnnn.push({ lineId: "custom-cn01", label: "", value: "Contact Guangzhou", visible: true });
  content.regions.Bbbb.push({ lineId: "phone", label: "Tél.", value: "+243 111 222 333", visible: true });
  find(content, "addressPrimary").visible = false;
  const saved = m.normalizeContent(content).content;
  const butembo = m.projectContent(saved, "Bbbb");
  const text = JSON.stringify(butembo);
  assert.doesNotMatch(text, /Guangzhou|Makiso/);
  assert.match(text, /111 222 333/);
  for (const scope of ["general", "Bbbb"]) assert.deepEqual(m.resolveLines(butembo, scope), m.resolveLines(saved, scope));
  const all = m.projectContent(saved, null);
  assert.deepEqual(m.resolveLines(all, "Cnnn"), m.resolveLines(saved, "Cnnn"));
});

test("changes are described by field name only", () => {
  const next = base();
  find(next, "phone").value = "+243 000 000 000";
  next.regions.Bbbb.push({ lineId: "rccm", label: "", value: "RCCM 2", visible: true });
  assert.deepEqual(m.describeChanges(base(), next), { fields: ["phone", "Bbbb.rccm"], scopes: ["general", "Bbbb"] });
});
