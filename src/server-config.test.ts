import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { parseServerEnvironment } from "./server-config.js";

const key = "x".repeat(40);\nconst admissionPrivateKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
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
    ACCOUNT_LINK_RATE_LIMIT_PEPPER: key,\n    ADMISSION_GRANT_PRIVATE_KEY_PEM: admissionPrivateKey,\n    ADMISSION_GRANT_KEY_ID: "admission-v1",\n    ADMISSION_GRANT_ISSUER: "https://api.example.test",\n    ADMISSION_GRANT_AUDIENCE: "psz-dedicated-admission",\n    ADMISSION_GRANT_LIFETIME_SECONDS: "90",\n    ADMISSION_PROTOCOL_VERSION: "1",\n    ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64: Buffer.alloc(32, 9).toString("base64"),\n    MATCHMAKER_SERVICE_KEY_ID: "matchmaker-v1",\n    MATCHMAKER_SERVICE_SECRET: key,\n    SERVER_HEARTBEAT_MAX_AGE_SECONDS: "30",
    PG_POOL_MAX: "12",
  };
}

test("parses valid production environment and exact origins", () => {
  const config = parseServerEnvironment(validEnv());
  assert.equal(config.port, 8080);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.databaseSsl, true);
  assert.equal(config.poolMax, 12);\n  assert.equal(config.admissionGrantLifetimeSeconds, 90);\n  assert.equal(config.admissionProtocolVersion, 1);\n  assert.equal(config.admissionTokenEncryptionKey.byteLength, 32);\n  assert.equal(config.matchmakerServiceKeyId, "matchmaker-v1");
  assert.deepEqual(config.allowedOrigins, ["https://www.example.test", "https://admin.example.test"]);
  assert.deepEqual(config.trustedProxyIps, []);
});

test("defaults the API listener to loopback unless deployment explicitly overrides it", () => {
  const env = validEnv();
  delete env.HOST;
  assert.equal(parseServerEnvironment(env).host, "127.0.0.1");
  env.HOST = "0.0.0.0";
  assert.equal(parseServerEnvironment(env).host, "0.0.0.0");
});

test("parses and normalizes an explicit exact-IP trusted proxy allowlist", () => {
  const env = validEnv();
  env.TRUSTED_PROXY_IPS = "10.0.0.10, 2001:0db8::1,10.0.0.10";
  assert.deepEqual(parseServerEnvironment(env).trustedProxyIps, ["10.0.0.10", "2001:db8::1"]);
});

test("rejects hostnames and CIDR ranges in the trusted proxy allowlist", () => {
  const env = validEnv();
  env.TRUSTED_PROXY_IPS = "proxy.internal";
  assert.throws(() => parseServerEnvironment(env), /Invalid IP address/);
  env.TRUSTED_PROXY_IPS = "10.0.0.0/24";
  assert.throws(() => parseServerEnvironment(env), /Invalid IP address/);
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

test("requires strong admission keys and validates the encryption key encoding", () => {
  const env = validEnv();
  delete env.MATCHMAKER_SERVICE_SECRET;
  assert.throws(() => parseServerEnvironment(env), /MATCHMAKER_SERVICE_SECRET/);
  env.MATCHMAKER_SERVICE_SECRET = key;
  env.ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64 = Buffer.alloc(31, 9).toString("base64");
  assert.throws(() => parseServerEnvironment(env), /32-byte key/);
  env.ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64 = Buffer.alloc(32, 9).toString("base64");
  env.ADMISSION_GRANT_LIFETIME_SECONDS = "301";
  assert.throws(() => parseServerEnvironment(env), /between 1 and 300/);
});
