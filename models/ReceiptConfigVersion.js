const mongoose = require("mongoose");

// Immutable published receipt configurations. A sale stores only
// { version, scope }, so these documents are never edited or deleted.
const receiptConfigVersionSchema = new mongoose.Schema({
  version: { type: Number, required: true, unique: true, min: 1 },
  schemaVersion: { type: Number, required: true },
  source: { type: String, enum: ["initial", "published"], default: "published" },
  // Moment from which new documents use this version.
  effectiveFrom: { type: Date, required: true },
  hash: { type: String, required: true, index: true },
  // Null when an older version already holds exactly this content
  // (republishing an earlier configuration): see contentOf.
  content: { type: mongoose.Schema.Types.Mixed, default: null },
  contentOf: { type: Number, default: null },
  logoIds: { type: [String], default: [] },
  // Which scopes and fields changed compared with the previous version.
  scopes: { type: [String], default: [] },
  changedFields: { type: [String], default: [] },
  draftedBy: { type: String, default: null },
  publishedBy: {
    id: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    username: { type: String, default: null },
  },
}, { timestamps: { createdAt: true, updatedAt: false }, minimize: false });

receiptConfigVersionSchema.index({ effectiveFrom: -1, version: -1 });

function rejectMutation() {
  throw new Error("Published receipt configurations are immutable");
}
for (const op of [
  "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace",
  "deleteOne", "deleteMany", "findOneAndDelete",
]) {
  receiptConfigVersionSchema.pre(op, rejectMutation);
}
// The only update ever allowed is the idempotent creation of version 1.
receiptConfigVersionSchema.pre("updateOne", function onlyInitialInsert() {
  const update = this.getUpdate() || {};
  if (!this.getOptions().upsert || Object.keys(update).some((key) => key !== "$setOnInsert")) rejectMutation();
});
receiptConfigVersionSchema.pre("save", function blockResave() {
  if (!this.isNew) rejectMutation();
});

module.exports = mongoose.models.ReceiptConfigVersion || mongoose.model("ReceiptConfigVersion", receiptConfigVersionSchema);
