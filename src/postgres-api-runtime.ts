import type { Pool } from "pg";
import { createAccountIdentityLinkHttpHandler } from "./account-identity-link-http-handler.js";
import { createAccountIdentityLinkingService } from "./account-identity-linking.js";
import { createApiHttpApplication } from "./api-http-application.js";
import { createCsrfProtection } from "./csrf-protection.js";
import { createNodeApiServer } from "./node-api-server.js";
import { PostgresAccountLinkRateLimiter } from "./postgres-account-link-rate-limiter.js";
import { PostgresAccountIdentityLinkStore } from "./postgres-account-identity-link-store.js";
import { PostgresSessionRateLimiter } from "./postgres-session-rate-limiter.js";
import { PostgresSessionStore } from "./postgres-session-store.js";
import { PostgresSteamAccountStore } from "./postgres-steam-account-store.js";
import { PostgresSteamAuthRateLimiter } from "./postgres-steam-auth-rate-limiter.js";
import { createSessionService, createSessionAuthenticator } from "./session-service.js";
import { createSessionHttpHandler } from "./session-http-handler.js";
import { createSteamAuthHttpHandler } from "./steam-auth-http-handler.js";
import { createSteamAuthService } from "./steam-auth-service.js";
import { SteamTicketVerifier } from "./steam-ticket-verifier.js";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

export interface PostgresApiRuntimeConfig {
  pool: Pool;
  publicOrigin: string;
  allowedOrigins: readonly string[];
  steamPublisherApiKey: string;
  steamAppId: number;
  sessionBindingPepper: string;
  csrfSecret: string;
  steamRateLimitPepper: string;
  sessionRateLimitPepper: string;
  accountLinkRateLimitPepper: string;
  getTrustedClientKey(request: IncomingMessage, socket: Socket): string;
  cookieName?: string;
  cookieSameSite?: "Strict" | "Lax";
}

/**
 * Composes the PostgreSQL stores, Steam verifier, session services, route handlers
 * and Node listener. The caller owns the Pool and must apply migrations beforehand.
 */
export function createPostgresApiRuntime(config: PostgresApiRuntimeConfig) {
  if (!config.pool) throw new TypeError("A PostgreSQL pool is required.");
  if (typeof config.getTrustedClientKey !== "function") throw new TypeError("A trusted client-key resolver is required.");
  const cookieName = config.cookieName ?? "__Host-psz_session";
  const origins = [...config.allowedOrigins];

  const sessionStore = new PostgresSessionStore(config.pool);
  const sessions = createSessionService({
    store: sessionStore,
    bindingPepper: config.sessionBindingPepper,
  });
  const authenticate = createSessionAuthenticator({ service: sessions, cookieName });
  const csrf = createCsrfProtection({ secret: config.csrfSecret });

  const steamVerifier = new SteamTicketVerifier({
    publisherApiKey: config.steamPublisherApiKey,
    appId: config.steamAppId,
    ticketIdentity: `psz-login-${config.steamAppId}`,
  });
  const steamAuth = createSteamAuthService({
    verifier: steamVerifier,
    accounts: new PostgresSteamAccountStore(config.pool),
    sessions,
  });
  const steamAuthRateLimit = new PostgresSteamAuthRateLimiter(config.pool, {
    clientKeyHashPepper: config.steamRateLimitPepper,
    getTrustedClientKey: request => request.headers.get("x-psz-runtime-client-key") ?? "",
  });

  const sessionRateLimit = new PostgresSessionRateLimiter(config.pool, {
    clientKeyHashPepper: config.sessionRateLimitPepper,
    getTrustedClientKey: request => request.headers.get("x-psz-runtime-client-key") ?? "",
  });

  const accountLinkRateLimit = new PostgresAccountLinkRateLimiter(config.pool, {
    clientKeyHashPepper: config.accountLinkRateLimitPepper,
    getTrustedClientKey: request => request.headers.get("x-psz-runtime-client-key") ?? "",
  });
  const accountLinking = createAccountIdentityLinkingService({
    store: new PostgresAccountIdentityLinkStore(config.pool),
    platformVerifiers: { steam: steamVerifier },
  });

  const steamAuthHandler = createSteamAuthHttpHandler({
    service: steamAuth,
    rateLimit: steamAuthRateLimit,
    allowedOrigins: origins,
    cookieName,
    cookieSameSite: config.cookieSameSite,
  });
  const sessionHandler = createSessionHttpHandler({
    service: sessions,
    authenticate,
    verifyCsrf: async (request, session) => csrf.verify(request, session),
    rateLimit: sessionRateLimit,
    allowedOrigins: origins,
    cookieName,
    cookieSameSite: config.cookieSameSite,
  });
  const accountLinkHandler = createAccountIdentityLinkHttpHandler({
    service: accountLinking,
    authenticate,
    verifyCsrf: async (request, session) => csrf.verify(request, session),
    rateLimit: accountLinkRateLimit,
    allowedOrigins: origins,
    enabledProviders: ["steam"],
  });

  const application = createApiHttpApplication({
    steamAuth: steamAuthHandler,
    sessions: sessionHandler,
    accountLinks: accountLinkHandler,
    authenticate,
    csrf,
    allowedOrigins: origins,
    readinessCheck: async () => { await config.pool.query("SELECT 1"); },
  });
  const server = createNodeApiServer({
    handler: application,
    publicOrigin: config.publicOrigin,
    getTrustedClientKey: config.getTrustedClientKey,
  });

  return {
    server,
    application,
    services: { sessions, steamAuth, accountLinking },
    stores: { sessionStore },
  };
}
