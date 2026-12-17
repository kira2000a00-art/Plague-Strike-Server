import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseServerEnvironment } from "./server-config.js";

const key = "x".repeat(40);
const admissionPrivateKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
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
    ADMISSION_GRANT_PRIVATE_KEY_PEM: admissionPrivateKey,
    ADMISSION_GRANT_KEY_ID: "admission-v1",
    ADMISSION_GRANT_ISSUER: "https://api.example.test",
    ADMISSION_GRANT_AUDIENCE: "psz-dedicated-admission",
    ADMISSION_GRANT_LIFETIME_SECONDS: "90",
    ADMISSION_PROTOCOL_VERSION: "1",
    ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64: Buffer.alloc(32, 9).toString("base64"),
    MATCHMAKER_SERVICE_KEY_ID: "matchmaker-v1",
    MATCHMAKER_SERVICE_SECRET: key,
    SERVER_ORCHESTRATOR_SERVICE_KEY_ID: "orchestrator-v1",
    SERVER_ORCHESTRATOR_SERVICE_SECRET: key,
    SERVER_REGISTRATION_SERVICE_KEY_ID: "registration-v1",
    SERVER_REGISTRATION_SERVICE_SECRET: "r".repeat(40),
    SERVER_HEARTBEAT_MAX_AGE_SECONDS: "30",
    DEDICATED_SERVER_SERVICE_KEYS_JSON: JSON.stringify([{
      keyId: "server-v1",
      serverInstanceId: "10000000-0000-4000-8000-000000000001",
      secret: key,
    }]),
    PG_POOL_MAX: "12",
  };
}

test("parses valid production environment and exact origins", () => {
  const config = parseServerEnvironment(validEnv());
  assert.equal(config.port, 8080);
  assert.equal(config.host, "127.0.0.1");
  assert.equal(config.databaseSsl, true);
  assert.equal(config.poolMax, 12);
  assert.equal(config.pgStatementTimeoutMs, 15_000);
  assert.equal(config.pgLockTimeoutMs, 5_000);
  assert.equal(config.pgIdleInTransactionTimeoutMs, 30_000);
  assert.equal(config.pgTransactionTimeoutMs, 45_000);
  assert.equal(config.admissionGrantLifetimeSeconds, 90);
  assert.equal(config.admissionProtocolVersion, 1);
  assert.equal(config.admissionTokenEncryptionKey.byteLength, 32);
  assert.equal(config.matchmakerServiceKeyId, "matchmaker-v1");
  assert.equal(config.serverOrchestratorServiceKeyId, "orchestrator-v1");
  assert.equal(config.serverOrchestratorServiceSecret, key);
  assert.equal(config.serverRegistrationServiceKeyId, "registration-v1");
  assert.equal(config.serverRegistrationServiceSecret, "r".repeat(40));
  assert.equal(config.serverProvisioningTimeoutSeconds, 300);
  assert.equal(config.dedicatedServerServiceKeys.length, 1);
  assert.equal(config.dedicatedServerServiceKeys[0]?.serverInstanceId, "10000000-0000-4000-8000-000000000001");
  assert.deepEqual(config.allowedOrigins, ["https://www.example.test", "https://admin.example.test"]);
  assert.deepEqual(config.trustedProxyIps, []);
});

test("requires the registration key pair and rejects key ID collisions", () => {
  const env = validEnv();
  delete env.SERVER_REGISTRATION_SERVICE_SECRET;
  assert.throws(() => parseServerEnvironment(env), /must be configured together/);
  env.SERVER_REGISTRATION_SERVICE_SECRET = "r".repeat(40);
  env.SERVER_REGISTRATION_SERVICE_KEY_ID = "orchestrator-v1";
  assert.throws(() => parseServerEnvironment(env), /must be unique/);
  env.SERVER_REGISTRATION_SERVICE_KEY_ID = "registration-v1";
  env.SERVER_REGISTRATION_SERVICE_SECRET = "short";
  assert.throws(() => parseServerEnvironment(env), /at least 32 UTF-8 bytes/);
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

test("validates separate Dedicated Server provisioning timeout", () => {
  const env = validEnv();
  env.SERVER_PROVISIONING_TIMEOUT_SECONDS = "29";
  assert.throws(() => parseServerEnvironment(env), /SERVER_PROVISIONING_TIMEOUT_SECONDS must be between 30 and 3600/);
  env.SERVER_PROVISIONING_TIMEOUT_SECONDS = "600";
  assert.equal(parseServerEnvironment(env).serverProvisioningTimeoutSeconds, 600);
});

test("bounds API PostgreSQL statement, lock, and idle-transaction timeouts", () => {
  const env = validEnv();
  env.API_PG_STATEMENT_TIMEOUT_MS = "60000";
  env.API_PG_LOCK_TIMEOUT_MS = "59999";
  env.API_PG_IDLE_IN_TRANSACTION_TIMEOUT_MS = "120000";
  env.API_PG_TRANSACTION_TIMEOUT_MS = "120001";
  const config = parseServerEnvironment(env);
  assert.equal(config.pgStatementTimeoutMs, 60_000);
  assert.equal(config.pgLockTimeoutMs, 59_999);
  assert.equal(config.pgIdleInTransactionTimeoutMs, 120_000);
  assert.equal(config.pgTransactionTimeoutMs, 120_001);

  env.API_PG_STATEMENT_TIMEOUT_MS = "999";
  assert.throws(() => parseServerEnvironment(env), /API_PG_STATEMENT_TIMEOUT_MS/);
  env.API_PG_STATEMENT_TIMEOUT_MS = "5000";
  env.API_PG_LOCK_TIMEOUT_MS = "5000";
  assert.throws(() => parseServerEnvironment(env), /must be lower than/);
  env.API_PG_LOCK_TIMEOUT_MS = "100";
  env.API_PG_IDLE_IN_TRANSACTION_TIMEOUT_MS = "120001";
  assert.throws(() => parseServerEnvironment(env), /API_PG_IDLE_IN_TRANSACTION_TIMEOUT_MS/);
  env.API_PG_IDLE_IN_TRANSACTION_TIMEOUT_MS = "30000";
  env.API_PG_TRANSACTION_TIMEOUT_MS = "30000";
  assert.throws(() => parseServerEnvironment(env), /must exceed statement and idle-in-transaction timeouts/);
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

test("orchestrator credentials are optional but must be a complete, unique strong pair", () => {
  const env = validEnv();
  delete env.SERVER_ORCHESTRATOR_SERVICE_KEY_ID;
  delete env.SERVER_ORCHESTRATOR_SERVICE_SECRET;
  assert.equal(parseServerEnvironment(env).serverOrchestratorServiceKeyId, undefined);
  env.SERVER_ORCHESTRATOR_SERVICE_KEY_ID = "orchestrator-v1";
  assert.throws(() => parseServerEnvironment(env), /must be configured together/);
  env.SERVER_ORCHESTRATOR_SERVICE_SECRET = "short";
  assert.throws(() => parseServerEnvironment(env), /at least 32 UTF-8 bytes/);
  env.SERVER_ORCHESTRATOR_SERVICE_SECRET = key;
  env.SERVER_ORCHESTRATOR_SERVICE_KEY_ID = "matchmaker-v1";
  assert.throws(() => parseServerEnvironment(env), /must be unique/);
  env.SERVER_ORCHESTRATOR_SERVICE_KEY_ID = "orchestrator-v1";
  env.DEDICATED_SERVER_SERVICE_KEYS_JSON = JSON.stringify([{
    keyId: "orchestrator-v1",
    serverInstanceId: "10000000-0000-4000-8000-000000000001",
    secret: key,
  }]);
  assert.throws(() => parseServerEnvironment(env), /duplicate service key ID/);
});

test("validates dedicated server service identities and prevents key ID collisions", () => {
  const env = validEnv();
  env.DEDICATED_SERVER_SERVICE_KEYS_JSON = JSON.stringify([{
    keyId: "matchmaker-v1",
    serverInstanceId: "10000000-0000-4000-8000-000000000001",
    secret: key,
  }]);
  assert.throws(() => parseServerEnvironment(env), /duplicate service key ID/);
  env.DEDICATED_SERVER_SERVICE_KEYS_JSON = JSON.stringify([{
    keyId: "server-v1",
    serverInstanceId: "not-a-uuid",
    secret: key,
  }]);
  assert.throws(() => parseServerEnvironment(env), /invalid keyId, serverInstanceId, or secret/);
  env.DEDICATED_SERVER_SERVICE_KEYS_JSON = "{";
  assert.throws(() => parseServerEnvironment(env), /valid JSON/);
});


test("accepts optional Apple and Google ID-token audiences and rejects malformed values", () => {
  const env = validEnv();
  env.APPLE_ID_TOKEN_AUDIENCE = "com.example.psz";
  env.APPLE_ID_TOKEN_TRUSTED_AUDIENCES = "com.example.psz,com.example.psz.web";
  env.APPLE_ID_TOKEN_AUTHORIZED_PARTIES = "com.example.psz.ios";
  env.GOOGLE_ID_TOKEN_AUDIENCE = "psz-server-client.apps.googleusercontent.com";
  env.GOOGLE_ID_TOKEN_TRUSTED_AUDIENCES = "psz-server-client.apps.googleusercontent.com,psz-android-client.apps.googleusercontent.com";
  env.GOOGLE_ID_TOKEN_AUTHORIZED_PARTIES = "psz-android-client.apps.googleusercontent.com";
  const config = parseServerEnvironment(env);
  assert.equal(config.appleIdTokenAudience, "com.example.psz");
  assert.deepEqual(config.appleIdTokenTrustedAudiences, ["com.example.psz", "com.example.psz.web"]);
  assert.deepEqual(config.appleIdTokenAuthorizedParties, ["com.example.psz.ios"]);
  assert.equal(config.googleIdTokenAudience, "psz-server-client.apps.googleusercontent.com");
  assert.deepEqual(config.googleIdTokenTrustedAudiences, [
    "psz-server-client.apps.googleusercontent.com", "psz-android-client.apps.googleusercontent.com",
  ]);
  assert.deepEqual(config.googleIdTokenAuthorizedParties, ["psz-android-client.apps.googleusercontent.com"]);

  env.APPLE_ID_TOKEN_TRUSTED_AUDIENCES = "another-client";
  assert.throws(() => parseServerEnvironment(env), /must include APPLE_ID_TOKEN_AUDIENCE/);
  delete env.APPLE_ID_TOKEN_TRUSTED_AUDIENCES;
  env.GOOGLE_ID_TOKEN_AUTHORIZED_PARTIES = "client one";
  assert.throws(() => parseServerEnvironment(env), /GOOGLE_ID_TOKEN_AUTHORIZED_PARTIES/);
  delete env.GOOGLE_ID_TOKEN_AUTHORIZED_PARTIES;
  delete env.GOOGLE_ID_TOKEN_AUDIENCE;
  env.GOOGLE_ID_TOKEN_TRUSTED_AUDIENCES = "google-client";
  assert.throws(() => parseServerEnvironment(env), /require GOOGLE_ID_TOKEN_AUDIENCE/);
  delete env.GOOGLE_ID_TOKEN_TRUSTED_AUDIENCES;
  env.APPLE_ID_TOKEN_AUDIENCE = "bad audience";
  assert.throws(() => parseServerEnvironment(env), /APPLE_ID_TOKEN_AUDIENCE/);
});


test("loads sensitive API settings from the systemd credential directory", () => {
  const env = validEnv();
  const directory = mkdtempSync(join(tmpdir(), "psz-api-credentials-"));
  const credentialNames = [
    "DATABASE_URL",
    "STEAM_PUBLISHER_API_KEY",
    "SESSION_BINDING_PEPPER",
    "CSRF_SECRET",
    "STEAM_RATE_LIMIT_PEPPER",
    "SESSION_RATE_LIMIT_PEPPER",
    "ACCOUNT_LINK_RATE_LIMIT_PEPPER",
    "ADMISSION_GRANT_PRIVATE_KEY_PEM",
    "ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64",
    "MATCHMAKER_SERVICE_SECRET",
    "SERVER_ORCHESTRATOR_SERVICE_SECRET",
    "SERVER_REGISTRATION_SERVICE_SECRET",
  ] as const;
  try {
    for (const name of credentialNames) {
      const value = env[name];
      assert.equal(typeof value, "string");
      writeFileSync(join(directory, name), value!, { mode: 0o600 });
      delete env[name];
    }
    env.CREDENTIALS_DIRECTORY = directory;
    const config = parseServerEnvironment(env);
    assert.equal(config.databaseUrl, "postgresql://psz:secret@db.example.test:5432/psz");
    assert.equal(config.steamPublisherApiKey, "steam-publisher-key");
    assert.equal(config.sessionBindingPepper, key);
    assert.equal(config.csrfSecret, key);
    assert.equal(config.matchmakerServiceSecret, key);
    assert.equal(config.serverOrchestratorServiceSecret, key);
    assert.equal(config.serverRegistrationServiceSecret, "r".repeat(40));
    assert.equal(config.admissionGrantPrivateKeyPem, admissionPrivateKey.trim());
    assert.equal(config.admissionTokenEncryptionKey.byteLength, 32);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("rejects duplicate direct and systemd credential sources for the same secret", () => {
  const env = validEnv();
  const directory = mkdtempSync(join(tmpdir(), "psz-api-credentials-"));
  try {
    writeFileSync(join(directory, "DATABASE_URL"), "postgresql://other:secret@db.example.test:5432/psz");
    env.CREDENTIALS_DIRECTORY = directory;
    assert.throws(() => parseServerEnvironment(env), /DATABASE_URL must be supplied by exactly one source/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("supports an explicit absolute credential file path and rejects relative paths", () => {
  const env = validEnv();
  const directory = mkdtempSync(join(tmpdir(), "psz-api-credentials-"));
  const file = join(directory, "database-url");
  try {
    writeFileSync(file, "postgresql://file-user:secret@db.example.test:5432/psz");
    delete env.DATABASE_URL;
    env.DATABASE_URL_FILE = file;
    assert.equal(parseServerEnvironment(env).databaseUrl, "postgresql://file-user:secret@db.example.test:5432/psz");
    env.DATABASE_URL_FILE = "relative/database-url";
    assert.throws(() => parseServerEnvironment(env), /DATABASE_URL_FILE must be an absolute path/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
