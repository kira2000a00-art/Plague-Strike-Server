import { test } from "node:test";
import assert from "node:assert/strict";
import { parseServerEnvironment } from "./server-config.js";

const key = "x".repeat(40);
function validEnv(): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: "postgresql://psz:secret@db.example.test:5432/psz",
    DATABASE_SSL: "true",
    PORT: "8080",
    HOST: "127.0.0.1",
    PUBLIC_ORIGIN: "https://api.example.test",
    ALLOWED_ORIGINS: "https://www.example.test,https://admin.example.test",
    STEAM_PUBLISHER_API_KEY: "steam-publisher-key",
    STEAM_APP_ID: "480",
    SESSION_BINDING_PEPPER: key,
    CSRF_SECRET: key,
    STEAM_RATE_LIMIT_PEPPER: key,
    SESSION_RATE_LIMIT_PEPPER: key,
    ACCOUNT_LINK_RATE_LIMIT_PEPPER: key,
    PG_POOL_MAX: "12",
  };
}

test("parses valid production environment and exact origins", () => {
  const config = parseServerEnvironment(validEnv());
  assert.equal(config.port, 8080);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.databaseSsl, true);
  assert.equal(config.poolMax, 12);
  assert.deepEqual(config.allowedOrigins, ["https://www.example.test", "https://admin.example.test"]);
});

test("defaults the API listener to loopback unless deployment explicitly overrides it", () => {
  const env = validEnv();
  delete env.HOST;
  assert.equal(parseServerEnvironment(env).host, "127.0.0.1");
  env.HOST = "0.0.0.0";
  assert.equal(parseServerEnvironment(env).host, "0.0.0.0");
});

test("requires explicit database TLS choice", () => {
  const env = validEnv();
  delete env.DATABASE_SSL;
  assert.throws(() => parseServerEnvironment(env), /DATABASE_SSL/);
});

test("rejects non-HTTPS and path-bearing browser origins", () => {
  const env = validEnv();
  env.ALLOWED_ORIGINS = "http://www.example.test";
  assert.throws(() => parseServerEnvironment(env), /exact HTTPS origin/);
  env.ALLOWED_ORIGINS = "https://www.example.test/path";
  assert.throws(() => parseServerEnvironment(env), /exact HTTPS origin/);
});

test("rejects weak secrets and invalid PostgreSQL URLs", () => {
  const env = validEnv();
  env.CSRF_SECRET = "short";
  assert.throws(() => parseServerEnvironment(env), /at least 32/);
  env.CSRF_SECRET = key;
  env.DATABASE_URL = "https://db.example.test";
  assert.throws(() => parseServerEnvironment(env), /PostgreSQL URL/);
});

test("deduplicates allowed origins and validates numeric bounds", () => {
  const env = validEnv();
  env.ALLOWED_ORIGINS = "https://www.example.test, https://www.example.test";
  assert.deepEqual(parseServerEnvironment(env).allowedOrigins, ["https://www.example.test"]);
  env.PORT = "70000";
  assert.throws(() => parseServerEnvironment(env), /PORT must be between/);
});
