const test = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const Version = require("./ReceiptConfigVersion");

test("published receipt configurations cannot be edited or deleted", async () => {
  mongoose.set("bufferCommands", false);
  try {
    const update = { $set: { hash: "x" } };
    for (const attempt of [
      () => Version.updateOne({ version: 1 }, update), () => Version.updateOne({ version: 1 }, update, { upsert: true }),
      () => Version.updateMany({}, update), () => Version.findOneAndUpdate({}, update), () => Version.replaceOne({}, {}),
      () => Version.deleteOne({}), () => Version.deleteMany({}), () => Version.findOneAndDelete({}),
    ]) await assert.rejects(async () => attempt(), /immutable/, String(attempt));
  } finally {
    mongoose.set("bufferCommands", true);
  }
});
