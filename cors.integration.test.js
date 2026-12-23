const test = require("node:test");
const assert = require("node:assert/strict");
const { app, validateStartupEnvironment } = require("./index");
const { normalizeOrigin, configuredOrigins } = require("./config/cors");

const FRONTEND = "https://dieuquipartage.netlify.app";

let server;
let baseUrl;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test("production origin is always explicit and safely normalized", () => {
  assert.equal(normalizeOrigin(`${FRONTEND}/`), FRONTEND);
  assert.equal(normalizeOrigin("javascript:alert(1)"), null);
  assert.equal(configuredOrigins({ production: true }).has(FRONTEND), true);
  assert.equal(configuredOrigins({ production: true }).has("http://localhost:5173"), false);
});

test("authorized production preflight succeeds before database readiness", async () => {
  const response = await fetch(`${baseUrl}/api/users/me`, {
    method: "OPTIONS",
    headers: {
      Origin: FRONTEND,
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "authorization,content-type",
    },
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), FRONTEND);
  assert.match(response.headers.get("access-control-allow-headers"), /Authorization/i);
  assert.match(response.headers.get("access-control-allow-methods"), /GET/);
});

test("unauthorized preflight is refused without an allow-origin header", async () => {
  const response = await fetch(`${baseUrl}/api/users/me`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://attacker.example",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "authorization",
    },
  });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("liveness is public while readiness and APIs expose a CORS-enabled 503", async () => {
  const live = await fetch(`${baseUrl}/api/health/live`, { headers: { Origin: FRONTEND } });
  assert.equal(live.status, 200);
  assert.equal(live.headers.get("access-control-allow-origin"), FRONTEND);
  assert.deepEqual(await live.json(), { ok: true, api: "ready" });

  const ready = await fetch(`${baseUrl}/api/health`, { headers: { Origin: FRONTEND } });
  assert.equal(ready.status, 503);
  assert.equal(ready.headers.get("access-control-allow-origin"), FRONTEND);

  const api = await fetch(`${baseUrl}/api/receipt-config/admin`, {
    headers: { Origin: FRONTEND, Authorization: "Bearer invalid" },
  });
  assert.equal(api.status, 503);
  assert.equal(api.headers.get("access-control-allow-origin"), FRONTEND);
  assert.equal((await api.json()).code, "DATABASE_UNAVAILABLE");
});

test("startup validation reports missing secrets without exposing values", () => {
  assert.throws(() => validateStartupEnvironment({}), /MONGO_URI is not set.*JWT_SECRET/);
  assert.deepEqual(validateStartupEnvironment({ MONGO_URI: "mongodb://db", JWT_SECRET: "x".repeat(32), PORT: "5000" }), {
    mongoUri: "mongodb://db",
    port: 5000,
  });
});
