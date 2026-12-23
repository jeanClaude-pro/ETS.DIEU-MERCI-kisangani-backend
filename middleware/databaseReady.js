const mongoose = require("mongoose");

function databaseReady(req, res, next) {
  if (mongoose.connection.readyState === 1) return next();
  res.set("Cache-Control", "no-store");
  return res.status(503).json({
    message: "Service temporarily unavailable",
    error: "Service temporarily unavailable",
    code: "DATABASE_UNAVAILABLE",
  });
}

module.exports = databaseReady;
