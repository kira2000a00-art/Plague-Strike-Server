import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseTrustedProxyAddresses } from "./trusted-proxy-client-key.js";

export interface DedicatedServerServiceKey {
  keyId: string;
  serverInstanceId: string;
  secret: string;
}

export interface ServerEnvironment {
  databaseUrl: string;
  databaseSsl: boolean;
  databaseSslCa?: string;
  port: number;
  host: string;
  publicOrigin: string;
  allowedOrigins: string[];
  trustedProxyIps: string[];
  steamPublisherApiKey: string;
  steamAppId: number;
  appleIdTokenAudience?: string;
  appleIdTokenTrustedAudiences?: string[];
  appleIdTokenAuthorizedParties?: string[];
  googleIdTokenAudience?: string;
  googleIdTokenTrustedAudiences?: string[];
  googleIdTokenAuthorizedParties?: string[];
  sessionBindingPepper: string;
  csrfSecret: string;
  steamRateLimitPepper: string;
  sessionRateLimitPepper: string;
  accountLinkRateLimitPepper: string;
  admissionGrantPrivateKeyPem: string;
  admissionGrantKeyId: string;
  admissionGrantIssuer: string;
  admissionGrantAudience: string;
  admissionGrantLifetimeSeconds: number;
  admissionProtocolVersion: number;
  admissionTokenEncryptionKey: Uint8Array;
  matchmakerServiceKeyId: string;
  matchmakerServiceSecret: string;
  serverOrchestratorServiceKeyId?: string;
  serverOrchestratorServiceSecret?: string;
  serverRegistrationServiceKeyId?: string;
  serverRegistrationServiceSecret?: string;
  serverHeartbeatMaxAgeSeconds: number;
  serverProvisioningTimeoutSeconds: number;
  dedicatedServerServiceKeys: DedicatedServerServiceKey[];
  poolMax: number;
  pgStatementTimeoutMs: number;
  pgLockTimeoutMs: number;
  pgIdleInTransactionTimeoutMs: number;
  pgTransactionTimeoutMs: number;
}

function optionalValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  const filePath = env[`${name}_FILE`]?.trim();
  const credentialsDirectory = env.CREDENTIALS_DIRECTORY?.trim();
  let credentialValue: string | undefined;

  if (credentialsDirectory) {
    if (!isAbsolute(credentialsDirectory)) {
      throw new Error("CREDENTIALS_DIRECTORY must be an absolute path.");
    }
    const credentialPath = join(credentialsDirectory, name);
    if (existsSync(credentialPath)) {
      try { credentialValue = readFileSync(credentialPath, "utf8"); }
      catch { throw new Error(`${name} systemd credential could not be read.`); }
    }
  }

  const suppliedSources = Number(direct !== undefined) + Number(Boolean(filePath)) +
    Number(credentialValue !== undefined);
  if (suppliedSources > 1) {
    throw new Error(`${name} must be supplied by exactly one source.`);
  }
  if (filePath) {
    if (!isAbsolute(filePath)) throw new Error(`${name}_FILE must be an absolute path.`);
    try { return readFileSync(filePath, "utf8"); }
    catch { throw new Error(`${name}_FILE could not be read.`); }
  }
  return credentialValue ?? direct;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = optionalValue(env, name)?.trim();
  if (!value) throw new Error(`Missing required environment variable or credential: ${name}`);
  return value;
}

function positiveInteger(value: string, name: string, min: number, max: number): number {
  if (!/^[0-9]+$/.test(value)) throw new Error(`${name} must be an integer.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be between ${min} and ${max}.`);
  }
  return parsed;
}

function optionalClientIdList(env: NodeJS.ProcessEnv, name: string): string[] | undefined {
  const raw = optionalValue(env, name);
  if (raw === undefined) return undefined;
  const values = raw.split(",").map(value => value.trim());
  if (values.length === 0 || values.length > 10 ||
      values.some(value => value.length === 0 || value.length > 512 || /\s/.test(value)) ||
      new Set(values).size !== values.length) {
    throw new Error(`${name} must be a comma-separated list of 1 to 10 unique client IDs without whitespace.`);
  }
  return values;
}

function secret(env: NodeJS.ProcessEnv, name: string): string {
  const value = required(env, name);
  if (Buffer.byteLength(value, "utf8") < 32) {
    throw new Error(`${name} must contain at least 32 UTF-8 bytes.`);
  }
  return value;
}

function exactHttpsOrigin(value: string, name: string): string {
  let parsed: URL;
  try { parsed = new URL(value); } catch { throw new Error(`${name} must be a valid HTTPS origin.`); }
  if (parsed.protocol !== "https:" || parsed.origin !== value || parsed.pathname !== "/" ||
      parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${name} must be an exact HTTPS origin without a path.`);
  }
  return parsed.origin;
}

function base64Key(value: string, name: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    throw new Error(`${name} must be a canonical Base64-encoded 32-byte key.`);
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.byteLength !== 32 || decoded.toString("base64") !== value) {
    throw new Error(`${name} must be a canonical Base64-encoded 32-byte key.`);
  }
  return new Uint8Array(decoded);
}

export function parseServerEnvironment(env: NodeJS.ProcessEnv): ServerEnvironment {
  const databaseUrl = required(env, "DATABASE_URL");
  let database: URL;
  try { database = new URL(databaseUrl); } catch { throw new Error("DATABASE_URL must be a valid PostgreSQL URL."); }
  if (database.protocol !== "postgres:" && database.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must be a valid PostgreSQL URL using postgres:// or postgresql://.");
  }

  const sslValue = required(env, "DATABASE_SSL").toLowerCase();
  if (sslValue !== "true" && sslValue !== "false") {
    throw new Error("DATABASE_SSL must be explicitly true or false.");
  }
  const databaseSsl = sslValue === "true";
  const databaseSslCa = optionalValue(env, "DATABASE_SSL_CA")?.trim() || undefined;
  if (databaseSslCa && !databaseSsl) throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=true.");

  const allowedOriginsRaw = required(env, "ALLOWED_ORIGINS");
  const allowedOrigins = [...new Set(allowedOriginsRaw.split(",").map(v => v.trim()).filter(Boolean))]
    .map((origin, index) => exactHttpsOrigin(origin, `ALLOWED_ORIGINS[${index}]`));
  if (allowedOrigins.length === 0) throw new Error("ALLOWED_ORIGINS must contain at least one HTTPS origin.");

  const trustedProxyIps = parseTrustedProxyAddresses(env.TRUSTED_PROXY_IPS);
  const steamAppId = positiveInteger(required(env, "STEAM_APP_ID"), "STEAM_APP_ID", 1, 2_147_483_647);
  const appleIdTokenAudience = optionalValue(env, "APPLE_ID_TOKEN_AUDIENCE")?.trim() || undefined;
  const googleIdTokenAudience = optionalValue(env, "GOOGLE_ID_TOKEN_AUDIENCE")?.trim() || undefined;
  const appleIdTokenTrustedAudiences = optionalClientIdList(env, "APPLE_ID_TOKEN_TRUSTED_AUDIENCES");
  const appleIdTokenAuthorizedParties = optionalClientIdList(env, "APPLE_ID_TOKEN_AUTHORIZED_PARTIES");
  const googleIdTokenTrustedAudiences = optionalClientIdList(env, "GOOGLE_ID_TOKEN_TRUSTED_AUDIENCES");
  const googleIdTokenAuthorizedParties = optionalClientIdList(env, "GOOGLE_ID_TOKEN_AUTHORIZED_PARTIES");
  if ((appleIdTokenTrustedAudiences || appleIdTokenAuthorizedParties) && !appleIdTokenAudience) {
    throw new Error("Apple OIDC audience/authorized-party lists require APPLE_ID_TOKEN_AUDIENCE.");
  }
  if ((googleIdTokenTrustedAudiences || googleIdTokenAuthorizedParties) && !googleIdTokenAudience) {
    throw new Error("Google OIDC audience/authorized-party lists require GOOGLE_ID_TOKEN_AUDIENCE.");
  }
  if (appleIdTokenTrustedAudiences && !appleIdTokenTrustedAudiences.includes(appleIdTokenAudience!)) {
    throw new Error("APPLE_ID_TOKEN_TRUSTED_AUDIENCES must include APPLE_ID_TOKEN_AUDIENCE.");
  }
  if (googleIdTokenTrustedAudiences && !googleIdTokenTrustedAudiences.includes(googleIdTokenAudience!)) {
    throw new Error("GOOGLE_ID_TOKEN_TRUSTED_AUDIENCES must include GOOGLE_ID_TOKEN_AUDIENCE.");
  }
  for (const [name, value] of [
    ["APPLE_ID_TOKEN_AUDIENCE", appleIdTokenAudience],
    ["GOOGLE_ID_TOKEN_AUDIENCE", googleIdTokenAudience],
  ] as const) {
    if (value !== undefined && (value.length > 512 || /\s/.test(value))) {
      throw new Error(`${name} must be a non-empty client ID without whitespace and at most 512 characters.`);
    }
  }
  const port = positiveInteger(env.PORT?.trim() || "8080", "PORT", 1, 65535);
  const poolMax = positiveInteger(env.PG_POOL_MAX?.trim() || "10", "PG_POOL_MAX", 1, 100);
  const pgStatementTimeoutMs = positiveInteger(
    env.API_PG_STATEMENT_TIMEOUT_MS?.trim() || "15000",
    "API_PG_STATEMENT_TIMEOUT_MS", 1_000, 60_000,
  );
  const pgLockTimeoutMs = positiveInteger(
    env.API_PG_LOCK_TIMEOUT_MS?.trim() || "5000",
    "API_PG_LOCK_TIMEOUT_MS", 100, 30_000,
  );
  const pgIdleInTransactionTimeoutMs = positiveInteger(
    env.API_PG_IDLE_IN_TRANSACTION_TIMEOUT_MS?.trim() || "30000",
    "API_PG_IDLE_IN_TRANSACTION_TIMEOUT_MS", 1_000, 120_000,
  );
  const pgTransactionTimeoutMs = positiveInteger(
    env.API_PG_TRANSACTION_TIMEOUT_MS?.trim() || "45000",
    "API_PG_TRANSACTION_TIMEOUT_MS", 5_000, 180_000,
  );
  if (pgLockTimeoutMs >= pgStatementTimeoutMs) {
    throw new Error("API_PG_LOCK_TIMEOUT_MS must be lower than API_PG_STATEMENT_TIMEOUT_MS.");
  }
  if (pgTransactionTimeoutMs <= pgStatementTimeoutMs ||
      pgTransactionTimeoutMs <= pgIdleInTransactionTimeoutMs) {
    throw new Error("API_PG_TRANSACTION_TIMEOUT_MS must exceed statement and idle-in-transaction timeouts.");
  }
  const grantPrivateKeyPem = required(env, "ADMISSION_GRANT_PRIVATE_KEY_PEM").replace(/\\n/g, "\n");
  if (!grantPrivateKeyPem.includes("-----BEGIN PRIVATE KEY-----") ||
      !grantPrivateKeyPem.includes("-----END PRIVATE KEY-----")) {
    throw new Error("ADMISSION_GRANT_PRIVATE_KEY_PEM must be an unencrypted PKCS#8 PEM private key.");
  }
  const admissionGrantKeyId = required(env, "ADMISSION_GRANT_KEY_ID");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(admissionGrantKeyId)) {
    throw new Error("ADMISSION_GRANT_KEY_ID has an invalid format.");
  }
  const matchmakerServiceKeyId = required(env, "MATCHMAKER_SERVICE_KEY_ID");
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(matchmakerServiceKeyId)) {
    throw new Error("MATCHMAKER_SERVICE_KEY_ID has an invalid format.");
  }
  const orchestratorKeyIdRaw = optionalValue(env, "SERVER_ORCHESTRATOR_SERVICE_KEY_ID")?.trim();
  const orchestratorSecretRaw = optionalValue(env, "SERVER_ORCHESTRATOR_SERVICE_SECRET")?.trim();
  if (Boolean(orchestratorKeyIdRaw) !== Boolean(orchestratorSecretRaw)) {
    throw new Error("SERVER_ORCHESTRATOR_SERVICE_KEY_ID and SERVER_ORCHESTRATOR_SERVICE_SECRET must be configured together.");
  }
  if (orchestratorKeyIdRaw && !/^[A-Za-z0-9._-]{1,64}$/.test(orchestratorKeyIdRaw)) {
    throw new Error("SERVER_ORCHESTRATOR_SERVICE_KEY_ID has an invalid format.");
  }
  if (orchestratorKeyIdRaw && orchestratorKeyIdRaw === matchmakerServiceKeyId) {
    throw new Error("Server orchestrator and matchmaker service key IDs must be unique.");
  }
  if (orchestratorSecretRaw && Buffer.byteLength(orchestratorSecretRaw, "utf8") < 32) {
    throw new Error("SERVER_ORCHESTRATOR_SERVICE_SECRET must contain at least 32 UTF-8 bytes.");
  }
  const registrationKeyIdRaw = optionalValue(env, "SERVER_REGISTRATION_SERVICE_KEY_ID")?.trim();
  const registrationSecretRaw = optionalValue(env, "SERVER_REGISTRATION_SERVICE_SECRET")?.trim();
  if (Boolean(registrationKeyIdRaw) !== Boolean(registrationSecretRaw)) {
    throw new Error("SERVER_REGISTRATION_SERVICE_KEY_ID and SERVER_REGISTRATION_SERVICE_SECRET must be configured together.");
  }
  if (registrationKeyIdRaw && !/^[A-Za-z0-9._-]{1,64}$/.test(registrationKeyIdRaw)) {
    throw new Error("SERVER_REGISTRATION_SERVICE_KEY_ID has an invalid format.");
  }
  if (registrationKeyIdRaw && [matchmakerServiceKeyId, orchestratorKeyIdRaw].includes(registrationKeyIdRaw)) {
    throw new Error("Server registration, orchestrator, and matchmaker service key IDs must be unique.");
  }
  if (registrationSecretRaw && Buffer.byteLength(registrationSecretRaw, "utf8") < 32) {
    throw new Error("SERVER_REGISTRATION_SERVICE_SECRET must contain at least 32 UTF-8 bytes.");
  }
  let dedicatedServerServiceKeys: DedicatedServerServiceKey[] = [];
  const dedicatedKeysRaw = optionalValue(env, "DEDICATED_SERVER_SERVICE_KEYS_JSON")?.trim();
  if (dedicatedKeysRaw) {
    let parsed: unknown;
    try { parsed = JSON.parse(dedicatedKeysRaw); }
    catch { throw new Error("DEDICATED_SERVER_SERVICE_KEYS_JSON must be valid JSON."); }
    if (!Array.isArray(parsed) || parsed.length > 256) {
      throw new Error("DEDICATED_SERVER_SERVICE_KEYS_JSON must be an array with at most 256 entries.");
    }
    const seenKeyIds = new Set<string>([matchmakerServiceKeyId, ...(orchestratorKeyIdRaw ? [orchestratorKeyIdRaw] : []), ...(registrationKeyIdRaw ? [registrationKeyIdRaw] : [])]);
    dedicatedServerServiceKeys = parsed.map((entry, index) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new Error(`DEDICATED_SERVER_SERVICE_KEYS_JSON[${index}] must be an object.`);
      }
      const record = entry as Record<string, unknown>;
      if (Object.keys(record).sort().join(",") !== "keyId,secret,serverInstanceId" ||
          typeof record.keyId !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(record.keyId) ||
          typeof record.serverInstanceId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.serverInstanceId) ||
          typeof record.secret !== "string" || Buffer.byteLength(record.secret, "utf8") < 32) {
        throw new Error(`DEDICATED_SERVER_SERVICE_KEYS_JSON[${index}] has invalid keyId, serverInstanceId, or secret.`);
      }
      if (seenKeyIds.has(record.keyId)) {
        throw new Error("DEDICATED_SERVER_SERVICE_KEYS_JSON contains a duplicate service key ID.");
      }
      seenKeyIds.add(record.keyId);
      return { keyId: record.keyId, serverInstanceId: record.serverInstanceId, secret: record.secret };
    });
  }

  return {
    databaseUrl,
    databaseSsl,
    ...(databaseSslCa ? { databaseSslCa } : {}),
    port,
    host: env.HOST?.trim() || "127.0.0.1",
    publicOrigin: exactHttpsOrigin(required(env, "PUBLIC_ORIGIN"), "PUBLIC_ORIGIN"),
    allowedOrigins,
    trustedProxyIps,
    steamPublisherApiKey: required(env, "STEAM_PUBLISHER_API_KEY"),
    steamAppId,
    ...(appleIdTokenAudience ? { appleIdTokenAudience } : {}),
    ...(appleIdTokenTrustedAudiences ? { appleIdTokenTrustedAudiences } : {}),
    ...(appleIdTokenAuthorizedParties ? { appleIdTokenAuthorizedParties } : {}),
    ...(googleIdTokenAudience ? { googleIdTokenAudience } : {}),
    ...(googleIdTokenTrustedAudiences ? { googleIdTokenTrustedAudiences } : {}),
    ...(googleIdTokenAuthorizedParties ? { googleIdTokenAuthorizedParties } : {}),
    sessionBindingPepper: secret(env, "SESSION_BINDING_PEPPER"),
    csrfSecret: secret(env, "CSRF_SECRET"),
    steamRateLimitPepper: secret(env, "STEAM_RATE_LIMIT_PEPPER"),
    sessionRateLimitPepper: secret(env, "SESSION_RATE_LIMIT_PEPPER"),
    accountLinkRateLimitPepper: secret(env, "ACCOUNT_LINK_RATE_LIMIT_PEPPER"),
    admissionGrantPrivateKeyPem: grantPrivateKeyPem,
    admissionGrantKeyId,
    admissionGrantIssuer: exactHttpsOrigin(required(env, "ADMISSION_GRANT_ISSUER"), "ADMISSION_GRANT_ISSUER"),
    admissionGrantAudience: required(env, "ADMISSION_GRANT_AUDIENCE"),
    admissionGrantLifetimeSeconds: positiveInteger(
      env.ADMISSION_GRANT_LIFETIME_SECONDS?.trim() || "90",
      "ADMISSION_GRANT_LIFETIME_SECONDS", 1, 300,
    ),
    admissionProtocolVersion: positiveInteger(
      env.ADMISSION_PROTOCOL_VERSION?.trim() || "1",
      "ADMISSION_PROTOCOL_VERSION", 1, 65535,
    ),
    admissionTokenEncryptionKey: base64Key(
      required(env, "ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64"),
      "ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64",
    ),
    matchmakerServiceKeyId,
    matchmakerServiceSecret: secret(env, "MATCHMAKER_SERVICE_SECRET"),
    ...(orchestratorKeyIdRaw && orchestratorSecretRaw ? {
      serverOrchestratorServiceKeyId: orchestratorKeyIdRaw,
      serverOrchestratorServiceSecret: orchestratorSecretRaw,
    } : {}),
    ...(registrationKeyIdRaw && registrationSecretRaw ? {
      serverRegistrationServiceKeyId: registrationKeyIdRaw,
      serverRegistrationServiceSecret: registrationSecretRaw,
    } : {}),
    serverHeartbeatMaxAgeSeconds: positiveInteger(
      env.SERVER_HEARTBEAT_MAX_AGE_SECONDS?.trim() || "30",
      "SERVER_HEARTBEAT_MAX_AGE_SECONDS", 5, 3600,
    ),
    serverProvisioningTimeoutSeconds: positiveInteger(
      env.SERVER_PROVISIONING_TIMEOUT_SECONDS?.trim() || "300",
      "SERVER_PROVISIONING_TIMEOUT_SECONDS", 30, 3600,
    ),
    dedicatedServerServiceKeys,
    poolMax,
    pgStatementTimeoutMs,
    pgLockTimeoutMs,
    pgIdleInTransactionTimeoutMs,
    pgTransactionTimeoutMs,
  };
}
