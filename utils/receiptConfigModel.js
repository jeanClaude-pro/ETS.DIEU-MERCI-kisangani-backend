// Receipt configuration: structure, validation and region rules. Pure code,
// no database. Mirrored by client/src/services/receiptConfig/model.ts (the
// two projects share no build step) — RECEIPT_CONFIG_DEFAULT_HASH is asserted
// by the tests on both sides so the original receipt can never drift.
//
// This only ever describes shop identity and messages. Transaction data
// (numbers, items, totals, payment…) is rendered by the receipt template
// from the sale itself and cannot be reached from here.
const crypto = require("node:crypto");

const SCHEMA_VERSION = 1;
const REGION_CODES = ["Bbbb", "Cnnn"];
const SCOPES = ["general", ...REGION_CODES];
const ALIGNMENTS = ["left", "center", "right"];
const TEXT_SIZES = ["small", "normal", "large", "xlarge"];

const HEADER_TYPES = [
  "logo", "businessName", "tradeName", "slogan", "addressPrimary", "addressSecondary", "cityCountry",
  "phone", "whatsapp", "email", "website", "rccm", "idNat", "taxNumber", "branchName", "custom",
];
const FOOTER_TYPES = [
  "thankYou", "appreciation", "keepReceipt", "returnPolicy", "exchangePolicy", "warranty", "contact",
  "openingHours", "promotion", "instructions", "custom",
];

const LIMITS = {
  label: 40,
  header: 120,
  footer: 300,
  footerLineBreaks: 5,
  customFields: 10,
  draftBytes: 60 * 1024,
};

const LINE_KEYS = ["id", "type", "label", "value", "visible", "onStub", "align", "bold", "uppercase", "size", "joinPrevious"];
const OVERRIDE_KEYS = ["lineId", "label", "value", "visible"];

const line = (type, value, extra = {}) => ({
  id: type, type, label: "", value, visible: true, onStub: false,
  align: "center", bold: false, uppercase: false, size: "normal", joinPrevious: false, ...extra,
});

// Exactly what the hard-coded receipt printed before this module existed.
// Never edit: it is also the configuration of every sale that predates it.
const DEFAULT_RECEIPT_CONTENT = Object.freeze({
  schemaVersion: SCHEMA_VERSION,
  header: [
    line("businessName", "Boutique C'EST DIEU QUI PARTAGE", { onStub: true, bold: true, uppercase: true, size: "xlarge" }),
    line("addressPrimary", "Av du 1er Janvier N°13, C. Makiso, Kisangani"),
    line("phone", "+243 839 336 794", { label: "Tél." }),
    line("rccm", "RCCM/KIS : 22-A-267", { joinPrevious: true }),
  ],
  footer: [
    line("thankYou", "Merci pour votre confiance.", { bold: true, uppercase: true, size: "large" }),
    line("keepReceipt", "Conservez ce reçu comme preuve d'achat."),
    line("returnPolicy", "Marchandises vendues non reprises, non échangées."),
  ],
  regions: { Bbbb: [], Cnnn: [] },
});

function contentHash(content) {
  return crypto.createHash("sha256").update(JSON.stringify(content)).digest("hex");
}

class ReceiptConfigError extends Error {
  constructor(message, errors = [], { status = 400, code = "INVALID_RECEIPT_CONFIG" } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.errors = errors;
  }
}

// Control characters, zero-width characters and bidirectional overrides
// (which can make printed text read differently from what was typed).
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARACTERS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
const HTML_LIKE = /<\s*[a-z!/?]|javascript\s*:|&#?\w+;/i;

function cleanText(value, multiline) {
  const text = value.normalize("NFC").replace(/\r\n?/g, "\n").replace(/[\t\u00a0]/g, " ").replace(UNSAFE_CHARACTERS, "");
  return multiline
    ? text.split("\n").map((part) => part.trim()).join("\n").replace(/\n{2,}/g, "\n").trim()
    : text.replace(/\s+/g, " ").trim();
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const WEBSITE = /^(https?:\/\/)?[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)+([/?#]\S*)?$/iu;
const PHONE = /^[+\d][\d\s().+/·,-]{5,}$/;
const LOGO_ID = /^[a-f\d]{24}$/;
const LINE_ID = /^[A-Za-z][A-Za-z\d-]{1,39}$/;

function formatProblem(type, value) {
  if (type === "email" && !EMAIL.test(value)) return "Adresse e-mail invalide.";
  if (type === "website" && !WEBSITE.test(value)) return "Adresse de site web invalide.";
  if ((type === "phone" || type === "whatsapp") && !PHONE.test(value)) return "Numéro invalide : chiffres, espaces et + uniquement.";
  if (type === "logo" && !LOGO_ID.test(value)) return "Logo invalide.";
  return null;
}

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Validates and rebuilds a configuration field by field (nothing unknown is
 * ever copied through). Returns { content, errors }; content is only
 * meaningful when errors is empty.
 */
function normalizeContent(input) {
  const errors = [];
  const fail = (path, message) => { if (errors.length < 50) errors.push({ path, message }); };
  const unknownKeys = (object, allowed, path) => {
    for (const key of Object.keys(object)) if (!allowed.includes(key)) fail(path, `Champ non pris en charge : ${key.slice(0, 40)}`);
  };

  if (!isPlainObject(input)) return { content: null, errors: [{ path: "", message: "Configuration manquante." }] };
  unknownKeys(input, ["schemaVersion", "header", "footer", "regions"], "");
  if (input.schemaVersion !== SCHEMA_VERSION) fail("schemaVersion", "Version de structure non prise en charge.");

  const ids = new Map();
  let customCount = 0;

  const text = (raw, max, path, { multiline = false } = {}) => {
    if (typeof raw !== "string") { fail(path, "Texte attendu."); return ""; }
    if (raw.length > max * 4) { fail(path, `${max} caractères au maximum.`); return ""; }
    if (HTML_LIKE.test(raw)) { fail(path, "Le HTML et le code ne sont pas autorisés."); return ""; }
    const value = cleanText(raw, multiline);
    if (value.length > max) fail(path, `${max} caractères au maximum.`);
    if (multiline && value.split("\n").length > LIMITS.footerLineBreaks) fail(path, `${LIMITS.footerLineBreaks} lignes au maximum.`);
    return value;
  };
  const flag = (raw, path) => {
    if (typeof raw !== "boolean") fail(path, "Valeur oui/non attendue.");
    return raw === true;
  };
  const choice = (raw, allowed, path) => {
    if (!allowed.includes(raw)) { fail(path, "Option non prise en charge."); return allowed[0]; }
    return raw;
  };

  const section = (name, types) => {
    const rows = input[name];
    if (!Array.isArray(rows)) { fail(name, "Liste attendue."); return []; }
    if (rows.length > types.length + LIMITS.customFields) { fail(name, "Trop de lignes."); return []; }
    const isFooter = name === "footer";
    return rows.map((raw, index) => {
      const at = isPlainObject(raw) && typeof raw.id === "string" && LINE_ID.test(raw.id) ? raw.id : `${name}[${index}]`;
      if (!isPlainObject(raw)) { fail(at, "Ligne invalide."); return null; }
      unknownKeys(raw, LINE_KEYS, at);
      const type = raw.type;
      if (!types.includes(type)) { fail(at, "Type d'information non pris en charge."); return null; }
      const custom = type === "custom";
      if (custom ? !/^custom-[a-z\d]{4,20}$/.test(String(raw.id)) : raw.id !== type) fail(at, "Identifiant de ligne invalide.");
      if (ids.has(raw.id)) fail(at, "Cette information est présente deux fois.");
      ids.set(raw.id, { type, isFooter });
      if (custom) customCount += 1;

      const label = text(raw.label, LIMITS.label, `${at}.label`);
      const value = text(raw.value, isFooter ? LIMITS.footer : LIMITS.header, `${at}.value`, { multiline: isFooter });
      const visible = flag(raw.visible, `${at}.visible`);
      if (visible && !value) fail(`${at}.value`, type === "logo" ? "Ajoutez une image ou masquez le logo." : "Saisissez un texte ou masquez cette ligne.");
      const problem = value ? formatProblem(type, value) : null;
      if (problem) fail(`${at}.value`, problem);
      return {
        id: String(raw.id), type, label, value, visible,
        onStub: flag(raw.onStub, `${at}.onStub`),
        align: choice(raw.align, ALIGNMENTS, `${at}.align`),
        bold: flag(raw.bold, `${at}.bold`),
        uppercase: flag(raw.uppercase, `${at}.uppercase`),
        size: choice(raw.size, TEXT_SIZES, `${at}.size`),
        joinPrevious: flag(raw.joinPrevious, `${at}.joinPrevious`),
      };
    }).filter(Boolean);
  };

  const header = section("header", HEADER_TYPES);
  const footer = section("footer", FOOTER_TYPES);
  if (customCount > LIMITS.customFields) fail("custom", `${LIMITS.customFields} informations personnalisées au maximum.`);

  const regions = { Bbbb: [], Cnnn: [] };
  if (!isPlainObject(input.regions)) fail("regions", "Configuration régionale manquante.");
  else {
    unknownKeys(input.regions, REGION_CODES, "regions");
    for (const code of REGION_CODES) {
      const rows = input.regions[code];
      if (!Array.isArray(rows) || rows.length > ids.size) { fail(`regions.${code}`, "Liste invalide."); continue; }
      const seen = new Set();
      for (const raw of rows) {
        const lineId = isPlainObject(raw) ? raw.lineId : null;
        const target = typeof lineId === "string" ? ids.get(lineId) : null;
        const at = `${code}.${target ? lineId : "?"}`;
        if (!target || seen.has(lineId)) { fail(at, "Information régionale inconnue ou répétée."); continue; }
        seen.add(lineId);
        unknownKeys(raw, OVERRIDE_KEYS, at);
        const label = text(raw.label, LIMITS.label, `${at}.label`);
        const value = text(raw.value, target.isFooter ? LIMITS.footer : LIMITS.header, `${at}.value`, { multiline: target.isFooter });
        const visible = flag(raw.visible, `${at}.visible`);
        if (visible && !value) fail(`${at}.value`, "Saisissez un texte ou masquez cette ligne pour la région.");
        const problem = value ? formatProblem(target.type, value) : null;
        if (problem) fail(`${at}.value`, problem);
        regions[code].push({ lineId, label, value, visible });
      }
      // Stable order, so the same settings always give the same hash.
      const order = [...ids.keys()];
      regions[code].sort((a, b) => order.indexOf(a.lineId) - order.indexOf(b.lineId));
    }
  }

  const content = { schemaVersion: SCHEMA_VERSION, header, footer, regions };
  if (errors.length === 0) {
    for (const scope of SCOPES) {
      const named = resolveLines(content, scope).header.some((row) => ["businessName", "tradeName"].includes(row.type));
      if (!named) fail(scope === "general" ? "businessName" : `${scope}.businessName`, "Un reçu doit afficher le nom de l'entreprise ou le nom commercial.");
    }
  }
  return { content, errors };
}

/** Printed lines for one scope: general values with the region's own on top. */
function resolveLines(content, scope) {
  const overrides = new Map((content.regions?.[scope] || []).map((entry) => [entry.lineId, entry]));
  const apply = (rows) => rows
    .map((row) => {
      const own = overrides.get(row.id);
      return own ? { ...row, label: own.label, value: own.value, visible: own.visible } : row;
    })
    .filter((row) => row.visible && row.value);
  return { header: apply(content.header), footer: apply(content.footer) };
}

/**
 * Which configuration a document uses. One region → that region's; both
 * regions (or none known) → the general one, so a mixed sale never shows
 * one region's private contact details.
 */
function scopeForItems(items) {
  const codes = new Set((items || []).map((item) => item?.regionCode || null));
  const [only] = codes;
  return codes.size === 1 && REGION_CODES.includes(only) ? only : "general";
}

/**
 * What a non-administrator's device needs to print: no other region's
 * settings for a region-limited account, and no hidden text at all.
 */
function projectContent(content, regionScope) {
  const regions = { Bbbb: [], Cnnn: [] };
  for (const code of REGION_CODES) if (!regionScope || regionScope === code) regions[code] = content.regions[code];
  const blankHidden = (entry) => (entry.visible ? entry : { ...entry, label: "", value: "" });
  const overridden = new Set(Object.values(regions).flat().map((entry) => entry.lineId));
  const keep = (rows) => rows.filter((row) => row.visible || overridden.has(row.id)).map(blankHidden);
  return {
    schemaVersion: content.schemaVersion,
    header: keep(content.header),
    footer: keep(content.footer),
    regions: { Bbbb: regions.Bbbb.map(blankHidden), Cnnn: regions.Cnnn.map(blankHidden) },
  };
}

function logoIdsOf(content) {
  const ids = new Set();
  for (const row of content.header) if (row.type === "logo" && row.value) ids.add(row.value);
  const logoLines = new Set(content.header.filter((row) => row.type === "logo").map((row) => row.id));
  for (const code of REGION_CODES) for (const entry of content.regions[code]) if (logoLines.has(entry.lineId) && entry.value) ids.add(entry.value);
  return [...ids];
}

/** Compact difference for the audit log and history: names, never contents. */
function describeChanges(before, after) {
  const fields = new Set();
  const scopes = new Set();
  for (const name of ["header", "footer"]) {
    const old = new Map(before[name].map((row) => [row.id, JSON.stringify(row)]));
    const now = new Map(after[name].map((row) => [row.id, JSON.stringify(row)]));
    for (const id of new Set([...old.keys(), ...now.keys()])) if (old.get(id) !== now.get(id)) { fields.add(id); scopes.add("general"); }
    if (before[name].map((row) => row.id).join() !== after[name].map((row) => row.id).join()) { fields.add(`${name}.order`); scopes.add("general"); }
  }
  for (const code of REGION_CODES) {
    const old = new Map(before.regions[code].map((entry) => [entry.lineId, JSON.stringify(entry)]));
    const now = new Map(after.regions[code].map((entry) => [entry.lineId, JSON.stringify(entry)]));
    for (const id of new Set([...old.keys(), ...now.keys()])) if (old.get(id) !== now.get(id)) { fields.add(`${code}.${id}`); scopes.add(code); }
  }
  return { fields: [...fields].slice(0, 60), scopes: SCOPES.filter((scope) => scopes.has(scope)) };
}

module.exports = {
  SCHEMA_VERSION, REGION_CODES, SCOPES, LIMITS, LOGO_ID, DEFAULT_RECEIPT_CONTENT,
  ReceiptConfigError, contentHash, normalizeContent, resolveLines, scopeForItems,
  projectContent, logoIdsOf, describeChanges,
};
