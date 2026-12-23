const mongoose = require("mongoose");

// Printer-ready logos (a few dozen KB each). Kept in MongoDB because the
// hosting filesystem is wiped on every deployment. Identical files are
// stored once (unique hash).
const receiptLogoSchema = new mongoose.Schema({
  hash: { type: String, required: true, unique: true },
  contentType: { type: String, enum: ["image/png", "image/jpeg", "image/webp"], required: true },
  width: { type: Number, required: true },
  height: { type: Number, required: true },
  bytes: { type: Number, required: true },
  data: { type: Buffer, required: true },
  lastUsedAt: { type: Date, required: true, default: Date.now },
  uploadedBy: { type: String, default: null },
}, { timestamps: { createdAt: true, updatedAt: false } });

module.exports = mongoose.models.ReceiptLogo || mongoose.model("ReceiptLogo", receiptLogoSchema);
