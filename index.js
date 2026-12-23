require("dotenv").config();
const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const rejectMongoOperators = require("./middleware/rejectMongoOperators");
const databaseReady = require("./middleware/databaseReady");
const { notFoundHandler, errorHandler } = require("./middleware/errorHandler");
const { corsOptions } = require("./config/cors");

const IS_PRODUCTION = process.env.NODE_ENV === "production";

const MIN_JWT_SECRET_LENGTH = 32;

const app = express();

// Real client IP behind the hosting proxy (Render: one hop). Needed for the
// login rate limiter; never `true`, which would trust spoofed headers.
const trustProxyHops = Number.parseInt(process.env.TRUST_PROXY ?? (IS_PRODUCTION ? "1" : "0"), 10);
app.set("trust proxy", Number.isInteger(trustProxyHops) && trustProxyHops >= 0 ? trustProxyHops : 0);
// Express 5 default, set explicitly: query strings never become objects
// (`?a[$ne]=x` stays a plain string key).
app.set("query parser", "simple");
app.disable("x-powered-by");

// Security headers. The API only serves JSON, so the strict default CSP is
// fine here; the frontend's own headers live in client/netlify.toml.
app.use(helmet({
  crossOriginResourcePolicy: { policy: "same-site" },
}));

// CORS: only the configured frontend origin(s), plus local dev servers
// outside production. Requests without an Origin (curl, health checks,
// server-to-server) are not browser cross-origin requests and pass through.
app.use(cors(corsOptions({ clientUrl: process.env.CLIENT_URL, production: IS_PRODUCTION })));

// Middleware
app.use(express.json({ limit: "100kb" }));
app.use(express.urlencoded({ extended: false, limit: "100kb" }));
app.use(rejectMongoOperators);
// Request log without query strings (searches may contain phone numbers).
morgan.token("path-only", (req) => (req.originalUrl || req.url || "").split("?")[0]);
app.use(morgan(':remote-addr - :remote-user [:date[clf]] ":method :path-only HTTP/:http-version" :status :res[content-length] ":user-agent"'));

// ====== Use Routes ======
app.use("/api/health", require("./routes/health"));
// CORS has already answered OPTIONS. Database-backed requests now fail fast
// with a CORS-enabled JSON 503 while MongoDB is unavailable.
app.use("/api", databaseReady);
app.use("/api/products", require("./routes/products"));
app.use("/api/sales", require("./routes/sales"));
app.use("/api/reports", require("./routes/reports"));
app.use("/api/customers", require("./routes/customers"));
app.use("/api/auth", require("./routes/auth"));
app.use("/api/users", require("./routes/users"));
app.use("/api/categories", require("./routes/categories"));
app.use("/api/expenses", require("./routes/expenses")); // ✅ Added expense routes
app.use("/api/exchange-rates", require("./routes/exchangeRates"));
app.use("/api/entries", require("./routes/entries"));
app.use("/api/audit-logs", require("./routes/auditLogs"));
app.use("/api/receipt-config", require("./routes/receiptConfig"));
// Default route
app.get("/", (req, res) => {
  res.send("ERP/POS System Backend is running...");
});

// Must stay last: JSON 404 + error responses without stack traces.
app.use(notFoundHandler);
app.use(errorHandler);

// ====== One-time backfill: legacy products predate the region field ======
// All pre-existing products are known to have shipped from China, so this
// assigns them automatically instead of blocking sales behind a manual prompt.
async function backfillProductRegions() {
  const Product = require("./models/Product");
  const { modifiedCount } = await Product.updateMany(
    { region: { $exists: false } },
    { $set: { region: "China", regionCode: "Cnnn" } }
  );
  if (modifiedCount) {
    console.log(`🌍 Backfilled region for ${modifiedCount} legacy product(s) -> China`);
  }
}

async function repairSaleItemSnapshots() {
  const Product = require("./models/Product");
  const Sale = require("./models/Sale");
  const { canonicalProductName, calculateLineTotal } = require("./utils/saleIntegrity");

  await Product.updateMany(
    { $or: [{ originalName: { $exists: false } }, { originalName: "" }] },
    [{ $set: { originalName: "$name" } }]
  );
  const products = await Product.find({}).select("name originalName region regionCode").lean();
  const productsById = new Map(products.map((product) => [String(product._id), product]));
  // Streamed in small batches: loading the whole sales history at once exhausts
  // the memory of a small instance and aborts the process (exit status 134).
  const sales = Sale.find({
    type: { $in: [...require("./utils/reportingPipelines").SALE_RECORD_TYPES] },
    "items.0": { $exists: true },
  }).select("items").lean().cursor({ batchSize: 200 });
  const isComplete = (item) => item.name && item.region && item.regionCode &&
    Number.isFinite(item.total) && Number.isFinite(item.subtotal);
  let repaired = 0;
  for await (const row of sales) {
    // Almost every sale is complete: skipped without building a full document.
    if (row.items.every((item) => !item.productId || isComplete(item))) continue;
    const sale = Sale.hydrate(row);
    let changed = false;
    for (const item of sale.items) {
      if (!item.productId) continue;
      const product = productsById.get(String(item.productId));
      if (!product?.region || !product?.regionCode) continue;
      const total = calculateLineTotal(item);
      if (!item.name) { item.name = canonicalProductName(product); changed = true; }
      if (!item.region) { item.region = product.region; changed = true; }
      if (!item.regionCode) { item.regionCode = product.regionCode; changed = true; }
      if (!Number.isFinite(item.total)) { item.total = total; changed = true; }
      if (!Number.isFinite(item.subtotal)) { item.subtotal = total; changed = true; }
    }
    if (changed) {
      // Direct repair avoids blocking startup on unrelated incomplete legacy rows.
      await Sale.updateOne(
        { _id: sale._id },
        { $set: { items: sale.items } }
      );
      repaired += 1;
    }
  }
  if (repaired) console.log(`Repaired canonical names, regions, and totals for ${repaired} sale(s)`);
}

// ====== Maintenance tasks (run after listen, never block or crash startup) ======
// Each task is isolated: a failure in one is logged but does not stop the
// others or affect the already-open server port.
async function runMaintenanceTasks() {
  const tasks = [
    // Insert-only: saved receipt settings are never overwritten.
    { name: "ensureInitialReceiptConfig", run: () => require("./utils/receiptConfigStore").ensureInitialReceiptConfig() },
    { name: "cleanupReceiptConfig", run: () => require("./utils/receiptConfigStore").cleanupReceiptConfig() },
    { name: "backfillProductRegions", run: backfillProductRegions },
    { name: "repairSaleItemSnapshots", run: repairSaleItemSnapshots },
    {
      name: "ensureWalkInCustomer",
      run: () => require("./utils/walkInCustomer").ensureWalkInCustomer(),
    },
    {
      name: "populateDefaultCategories",
      run: async () => {
        const result = await require("./utils/defaultCategories").populateDefaultCategories();
        console.log(`Categories ready: ${result.added.length} added, ${result.totalCount} total`);
      },
    },
  ];
  for (const task of tasks) {
    try {
      await task.run();
    } catch (err) {
      console.error(`⚠️ Maintenance task "${task.name}" failed:`, err.message);
    }
  }
}

// ====== DB + Server Startup ======
const DB_RETRY_MS = [5_000, 15_000, 30_000, 60_000];
let databaseAttempt = 0;
let databaseConnecting = false;
let maintenanceStarted = false;

function validateStartupEnvironment(env = process.env) {
  const errors = [];
  if (!env.MONGO_URI) errors.push("MONGO_URI is not set");
  if (!env.JWT_SECRET || env.JWT_SECRET.length < MIN_JWT_SECRET_LENGTH) {
    errors.push(`JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters long`);
  }
  if (errors.length) throw new Error(errors.join("; "));
  const port = Number.parseInt(env.PORT || "5000", 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid TCP port");
  return { mongoUri: env.MONGO_URI, port };
}

function connectDatabaseWithRetry(mongoUri) {
  if (databaseConnecting || mongoose.connection.readyState === 1) return;
  databaseConnecting = true;
  mongoose.connect(mongoUri, { serverSelectionTimeoutMS: 10_000 })
    .then(() => {
      databaseAttempt = 0;
      console.log("Connected to MongoDB Atlas");
      if (!maintenanceStarted) {
        maintenanceStarted = true;
        void runMaintenanceTasks();
      }
    })
    .catch((err) => {
      const delay = DB_RETRY_MS[Math.min(databaseAttempt, DB_RETRY_MS.length - 1)];
      databaseAttempt += 1;
      console.error(`MongoDB connection failed; retrying in ${delay / 1000}s:`, err.message);
      setTimeout(() => connectDatabaseWithRetry(mongoUri), delay);
    })
    .finally(() => { databaseConnecting = false; });
}

function installProcessSafetyNets() {
  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled promise rejection:", reason);
  });
  process.on("uncaughtException", (err) => {
    console.error("Uncaught exception, exiting:", err);
    process.exit(1);
  });
}

/** On a deployment or restart, requests in progress are answered first. */
function stopGracefully(server) {
  let stopping = false;
  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received: finishing requests in progress`);
    const finish = (code) => mongoose.disconnect().catch(() => undefined).finally(() => process.exit(code));
    setTimeout(() => finish(1), 20_000).unref();
    server.close(() => finish(0));
    server.closeIdleConnections();
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
}

function startServer(env = process.env) {
  const { mongoUri, port } = validateStartupEnvironment(env);
  mongoose.set("bufferCommands", false);
  installProcessSafetyNets();
  const server = app.listen(port, "0.0.0.0", () => {
    // Render gets a listening port immediately; database readiness remains
    // visible through /api/health while the bounded reconnect loop runs.
    console.log(`Server listening on port ${port}`);
    connectDatabaseWithRetry(mongoUri);
  });
  // Longer than the proxy in front of us keeps its connections: otherwise it
  // may reuse one we just closed and answer a random 502.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
  stopGracefully(server);
  return server;
}

if (require.main === module) {
  try {
    startServer();
  } catch (error) {
    console.error("Invalid startup configuration:", error.message);
    process.exit(1);
  }
}

module.exports = { app, startServer, validateStartupEnvironment, connectDatabaseWithRetry };
