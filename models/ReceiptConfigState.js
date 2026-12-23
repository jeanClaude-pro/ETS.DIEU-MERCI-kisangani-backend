const mongoose = require("mongoose");

// One document (_id "main"): which version is live, plus the single shared
// draft. `revision` increases on every administrative write; a write naming
// an older revision is refused, so two administrators can't overwrite each
// other silently.
const receiptConfigStateSchema = new mongoose.Schema({
  _id: { type: String, default: "main" },
  publishedVersion: { type: Number, required: true },
  revision: { type: Number, required: true, default: 1 },
  draft: {
    type: new mongoose.Schema({
      content: { type: mongoose.Schema.Types.Mixed, required: true },
      basedOn: { type: Number, required: true },
      updatedAt: { type: Date, required: true },
      updatedBy: { type: String, default: null },
    }, { _id: false, minimize: false }),
    default: null,
  },
}, { minimize: false, versionKey: false });

module.exports = mongoose.models.ReceiptConfigState || mongoose.model("ReceiptConfigState", receiptConfigStateSchema);
