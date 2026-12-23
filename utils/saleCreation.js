const mongoose = require("mongoose");
const Sale = require("../models/Sale");
const Product = require("../models/Product");
const {
  buildCanonicalSaleItem,
  calculateSaleFinancials,
  allocateSaleFinancialsToItems,
} = require("./saleIntegrity");
const { aggregateItemQuantities } = require("./saleMutations");
const { generateBarcodeToken, formatReceiptNumber } = require("./barcodeId");
const { saleCodeFor } = require("./saleCode");
const { saleItemError, saleChargesError, toFiniteNumber } = require("./validate");
const { receiptConfigForSale } = require("./receiptConfigStore");

class MutationError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Returned instead of throwing when a clientSaleId has already been fully
// processed — the caller (route handler) should respond as if the sale had
// just been created, not as an error.
class IdempotentReplay {
  constructor(existingSale) {
    this.existingSale = existingSale;
  }
}

const MAX_IDENTITY_ATTEMPTS = 3;

// Best-effort pre-check to avoid a wasted transaction; the unique index on
// barcodeToken is the real guarantee against a collision slipping through.
async function generateUniqueIdentity() {
  for (let attempt = 0; attempt < MAX_IDENTITY_ATTEMPTS; attempt += 1) {
    const barcodeToken = generateBarcodeToken();
    // eslint-disable-next-line no-await-in-loop
    const exists = await Sale.exists({ barcodeToken });
    if (!exists) return { barcodeToken, receiptNumber: formatReceiptNumber(barcodeToken) };
  }
  throw new Error("Failed to generate a unique barcode identity after several attempts");
}

function centsOf(value) {
  return Math.round((Number(value) || 0) * 100);
}

// Semantic replay check for a repeated clientSaleId (Part idempotency §21):
// equality is never decided by clientSaleId alone. Compares only the fields
// that define the business transaction — never transport/timing metadata —
// so a genuine retry of the exact same sale is recognized, while a
// different sale that happens to reuse an id (a bug, or tampering) is not.
function salePayloadMatches(existingSale, { items, customer, total, paymentMethod }) {
  const existingItems = (existingSale.items || [])
    .map((item) => ({ productId: String(item.productId || ""), quantity: Number(item.quantity), price: centsOf(item.price) }))
    .sort((a, b) => a.productId.localeCompare(b.productId));
  const incomingItems = (Array.isArray(items) ? items : [])
    .map((item) => ({ productId: String(item?.productId || ""), quantity: Number(item?.quantity), price: centsOf(item?.price) }))
    .sort((a, b) => a.productId.localeCompare(b.productId));

  if (existingItems.length !== incomingItems.length) return false;
  for (let i = 0; i < existingItems.length; i += 1) {
    const a = existingItems[i];
    const b = incomingItems[i];
    if (a.productId !== b.productId || a.quantity !== b.quantity || a.price !== b.price) return false;
  }

  const existingCustomer = existingSale.customer || {};
  const incomingCustomer = customer || {};
  if (String(existingCustomer.name || "").trim() !== String(incomingCustomer.name || "").trim()) return false;
  if (String(existingCustomer.phone || "").trim() !== String(incomingCustomer.phone || "").trim()) return false;

  if (total !== undefined && centsOf(existingSale.total) !== centsOf(total)) return false;
  if (paymentMethod !== undefined && String(existingSale.paymentMethod || "") !== String(paymentMethod || "")) return false;

  return true;
}

function legacySaleId() {
  return `SALE-${Date.now()}-${Math.random().toString(36).substr(2, 5).toUpperCase()}`;
}

function legacySaleNumber() {
  return `SN-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
}

const CLIENT_OCCURRED_AT_FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const DEFAULT_OFFLINE_SALE_MAX_AGE_DAYS = 30;

function offlineSaleMaxAgeMs() {
  const days = Number(process.env.OFFLINE_SALE_MAX_AGE_DAYS);
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_OFFLINE_SALE_MAX_AGE_DAYS) * 24 * 60 * 60 * 1000;
}

// Pure validation of the offline sale's true transaction time (Part T):
// must be a real date, not suspiciously in the future (small clock-skew
// tolerance), and not older than the offline window — otherwise any POS
// user could backdate a sale out of an already-closed day's report.
function validateClientOccurredAt(clientOccurredAt, now = Date.now(), maxAgeMs = offlineSaleMaxAgeMs()) {
  if (!clientOccurredAt) return { ok: true, date: null };
  if (typeof clientOccurredAt !== "string" && typeof clientOccurredAt !== "number") {
    return { ok: false, error: "clientOccurredAt is not a valid date" };
  }
  const parsed = new Date(clientOccurredAt);
  if (Number.isNaN(parsed.getTime())) {
    return { ok: false, error: "clientOccurredAt is not a valid date" };
  }
  if (parsed.getTime() > now + CLIENT_OCCURRED_AT_FUTURE_TOLERANCE_MS) {
    return { ok: false, error: "clientOccurredAt cannot be in the future" };
  }
  if (parsed.getTime() < now - maxAgeMs) {
    return { ok: false, error: "clientOccurredAt is older than the allowed offline window" };
  }
  return { ok: true, date: parsed };
}

/**
 * Shared authoritative sale-creation core used by both the online
 * `POST /api/sales` and offline `POST /api/sales/sync` endpoints. Never
 * trusts client product/financial data — items are re-validated and
 * reloaded from Product; only quantity+price are taken from the caller.
 *
 * `identity`, when provided (offline sync), supplies the exact
 * barcodeToken/receiptNumber/clientSaleId to use — they are never
 * regenerated once a sale has been printed. When omitted (online path),
 * a fresh identity is generated here.
 *
 * `updateCustomerData`/`recalculateCustomerStats` are injected by the
 * caller (routes/sales.js) so this module reuses the exact same
 * customer-upsert/stat-recalculation logic as the edit/void/delete
 * endpoints instead of duplicating it.
 */
async function createSaleTransaction({
  items,
  safeCustomer,
  salesPerson,
  paymentMethod,
  notes,
  exchangeRateSnapshot,
  discount,
  tax,
  transportCost,
  otherCharges,
  identity,
  createdAtOverride,
  origin,
  receiptConfigVersion,
  onReceiptConfigRejected,
  updateCustomerData,
  recalculateCustomerStats,
}) {
  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new MutationError(400, "Sale must contain at least one item");
  }

  if (items.length > 500) throw new MutationError(400, "Too many items in one sale");
  const chargesError = saleChargesError({ discount, tax, transportCost, otherCharges });
  if (chargesError) throw new MutationError(400, chargesError);

  let subtotal = 0;
  const enrichedItems = [];
  for (const rawItem of items) {
    const itemError = saleItemError(rawItem);
    if (itemError) throw new MutationError(400, itemError);
    const productId = String(rawItem.productId);
    const quantity = toFiniteNumber(rawItem.quantity);
    const price = toFiniteNumber(rawItem.price);

    // eslint-disable-next-line no-await-in-loop
    const product = await Product.findById(productId).lean();
    if (!product) throw new MutationError(400, `Product not found: ${productId}`);

    if (typeof product.stock !== "number" || product.stock < quantity) {
      throw new MutationError(400, `Insufficient stock for ${product.name || productId}. Available: ${product.stock ?? 0}`);
    }

    if (!product.region || !product.regionCode) {
      throw new MutationError(400, `Product "${product.name || productId}" has no region assigned. Contact an administrator.`);
    }

    const canonicalItem = buildCanonicalSaleItem(product, { quantity, price });
    subtotal += canonicalItem.total;
    enrichedItems.push(canonicalItem);
  }

  const financials = calculateSaleFinancials(subtotal, { discount, tax, transportCost, otherCharges });
  if (financials.total < 0) throw new MutationError(400, "Discount cannot exceed the sale amount");
  const allocatedItems = allocateSaleFinancialsToItems(enrichedItems, financials);
  const total = financials.total;

  const resolvedIdentity = identity?.barcodeToken
    ? identity
    : await generateUniqueIdentity();

  // An unknown reference never blocks the sale itself (the money and stock
  // are real); it is left out and reported instead of being guessed.
  const receiptConfig = await receiptConfigForSale({
    submitted: receiptConfigVersion, origin: origin || "online", items: allocatedItems,
  });
  if (receiptConfig.rejected) onReceiptConfigRejected?.(receiptConfigVersion);

  // One timestamp for both createdAt and the printed sale code, so a sale
  // made a millisecond before midnight cannot get tomorrow's date in its code.
  const createdAt = createdAtOverride || new Date();

  const saleData = {
    saleId: legacySaleId(),
    saleCode: saleCodeFor({ type: "sale", occurredAt: createdAt, barcodeToken: resolvedIdentity.barcodeToken }),
    saleNumber: legacySaleNumber(),
    barcodeToken: resolvedIdentity.barcodeToken,
    receiptNumber: resolvedIdentity.receiptNumber,
    ...(identity?.clientSaleId && { clientSaleId: identity.clientSaleId }),
    origin: origin || "online",
    ...(origin === "offline" && { syncedAt: new Date() }),
    customer: safeCustomer,
    customerId: null,
    items: allocatedItems,
    ...financials,
    cost: allocatedItems.reduce((sum, item) => sum + item.cost, 0),
    profit: total - allocatedItems.reduce((sum, item) => sum + item.cost, 0),
    paymentMethod,
    status: "completed",
    salesPerson: salesPerson || "Admin",
    type: "sale",
    notes: typeof notes === "string" ? notes.slice(0, 1000) : "",
    ...(exchangeRateSnapshot && typeof exchangeRateSnapshot === "object" && {
      exchangeRateSnapshot: {
        rateId: exchangeRateSnapshot.rateId || null,
        rate: toFiniteNumber(exchangeRateSnapshot.rate, { min: 0, max: 1e7, exclusiveMin: true }),
        effectiveFrom: exchangeRateSnapshot.effectiveFrom
          ? new Date(exchangeRateSnapshot.effectiveFrom)
          : null,
      },
    }),
    ...(receiptConfig.reference && { receiptConfig: receiptConfig.reference }),
    // Only the offline-sync path ever supplies this — it preserves the true
    // transaction time instead of the later sync time. Mongoose only
    // auto-populates createdAt when it isn't already present on the doc.
    createdAt,
  };

  const session = await mongoose.startSession();
  let savedSale;
  try {
    await session.withTransaction(async () => {
      if (!safeCustomer.isWalkIn && safeCustomer.phone) {
        saleData.customerId = await updateCustomerData(safeCustomer, session);
      }
      for (const [productId, quantity] of aggregateItemQuantities(enrichedItems)) {
        // eslint-disable-next-line no-await-in-loop
        const updated = await Product.findOneAndUpdate(
          { _id: productId, stock: { $gte: quantity } },
          { $inc: { stock: -quantity } },
          { new: true, session }
        );
        if (!updated) throw new MutationError(409, "Stock changed for an item. Please refresh and try again.");
      }
      [savedSale] = await Sale.create([saleData], { session });
      if (saleData.customerId) await recalculateCustomerStats(saleData.customerId, session);
    });
  } catch (error) {
    // A clientSaleId race: two concurrent requests for the same offline sale
    // both passed the pre-check in the caller, and this one lost. The
    // transaction aborted atomically (stock decrement included), so no
    // double-processing occurred — the caller should treat this as a
    // successful idempotent replay, not a failure.
    if (error?.code === 11000 && identity?.clientSaleId && String(error.message || "").includes("clientSaleId")) {
      const existingSale = await Sale.findOne({ clientSaleId: identity.clientSaleId });
      if (existingSale) {
        await session.endSession();
        return new IdempotentReplay(existingSale);
      }
    }
    await session.endSession();
    throw error;
  }
  await session.endSession();
  return savedSale;
}

module.exports = {
  MutationError,
  IdempotentReplay,
  createSaleTransaction,
  generateUniqueIdentity,
  validateClientOccurredAt,
  offlineSaleMaxAgeMs,
  salePayloadMatches,
};
