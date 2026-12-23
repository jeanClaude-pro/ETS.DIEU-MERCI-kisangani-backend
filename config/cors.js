const PRODUCTION_CLIENT_ORIGINS = ["https://dieuquipartage.netlify.app"];
const DEVELOPMENT_CLIENT_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:4173",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:4173",
];

function normalizeOrigin(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function configuredOrigins({ clientUrl = "", production = false } = {}) {
  const configured = String(clientUrl).split(",").map(normalizeOrigin).filter(Boolean);
  return new Set([
    ...PRODUCTION_CLIENT_ORIGINS,
    ...configured,
    ...(production ? [] : DEVELOPMENT_CLIENT_ORIGINS),
  ]);
}

function corsOptions({ clientUrl = "", production = false } = {}) {
  const allowedOrigins = configuredOrigins({ clientUrl, production });
  return {
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      const normalized = normalizeOrigin(origin);
      if (normalized && allowedOrigins.has(normalized)) return callback(null, true);
      return callback(new Error("Not allowed by CORS"));
    },
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    credentials: false,
    optionsSuccessStatus: 204,
    maxAge: 600,
  };
}

module.exports = {
  PRODUCTION_CLIENT_ORIGINS,
  DEVELOPMENT_CLIENT_ORIGINS,
  normalizeOrigin,
  configuredOrigins,
  corsOptions,
};
