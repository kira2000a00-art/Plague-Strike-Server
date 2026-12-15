import { parseTrustedProxyAddresses } from "./trusted-proxy-client-key.js";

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
  sessionBindingPepper: string;
  csrfSecret: string;
  steamRateLimitPepper: string;
  sessionRateLimitPepper: string;
  accountLinkRateLimitPepper: string;
  poolMax: number;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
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
  const databaseSslCa = env.DATABASE_SSL_CA?.trim() || undefined;
  if (databaseSslCa && !databaseSsl) throw new Error("DATABASE_SSL_CA requires DATABASE_SSL=true.");

  const allowedOriginsRaw = required(env, "ALLOWED_ORIGINS");
  const allowedOrigins = [...new Set(allowedOriginsRaw.split(",").map(v => v.trim()).filter(Boolean))]
    .map((origin, index) => exactHttpsOrigin(origin, `ALLOWED_ORIGINS[${index}]`));
  if (allowedOrigins.length === 0) throw new Error("ALLOWED_ORIGINS must contain at least one HTTPS origin.");

  const trustedProxyIps = parseTrustedProxyAddresses(env.TRUSTED_PROXY_IPS);
  const steamAppId = positiveInteger(required(env, "STEAM_APP_ID"), "STEAM_APP_ID", 1, 2_147_483_647);
  const port = positiveInteger(env.PORT?.trim() || "8080", "PORT", 1, 65535);
  const poolMax = positiveInteger(env.PG_POOL_MAX?.trim() || "10", "PG_POOL_MAX", 1, 100);

  return {
    databaseUrl,
    databaseSsl,
    ...(databaseSslCa ? { databaseSslCa } : {}),
    port,
    // Loopback is the safe default for a local TLS-terminating reverse proxy.
    // Container deployments must explicitly set HOST=0.0.0.0 when required.
    host: env.HOST?.trim() || "127.0.0.1",
    publicOrigin: exactHttpsOrigin(required(env, "PUBLIC_ORIGIN"), "PUBLIC_ORIGIN"),
    allowedOrigins,
    trustedProxyIps,
    steamPublisherApiKey: required(env, "STEAM_PUBLISHER_API_KEY"),
    steamAppId,
    sessionBindingPepper: secret(env, "SESSION_BINDING_PEPPER"),
    csrfSecret: secret(env, "CSRF_SECRET"),
    steamRateLimitPepper: secret(env, "STEAM_RATE_LIMIT_PEPPER"),
    sessionRateLimitPepper: secret(env, "SESSION_RATE_LIMIT_PEPPER"),
    accountLinkRateLimitPepper: secret(env, "ACCOUNT_LINK_RATE_LIMIT_PEPPER"),
    poolMax,
  };
}
