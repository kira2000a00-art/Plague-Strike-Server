import type { Pool } from "pg";
import { createPublicKey } from "node:crypto";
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
import { PostgresSteamOpenIdChallengeStore } from "./postgres-steam-openid-challenge-store.js";
import { SteamOpenIdVerifier } from "./steam-openid-verifier.js";
import { createSteamOpenIdHttpHandler } from "./steam-openid-http-handler.js";
import { OidcIdTokenVerifier } from "./oidc-id-token-verifier.js";
import { PostgresMobileAuthChallengeStore } from "./postgres-mobile-auth-challenge-store.js";
import { PostgresOidcAccountStore } from "./postgres-oidc-account-store.js";
import { createMobileAuthService } from "./mobile-auth-service.js";
import { createMobileAuthHttpHandler } from "./mobile-auth-http-handler.js";
import { PostgresServiceRequestNonceStore } from "./postgres-service-request-nonce-store.js";
import { createServiceRequestAuthenticator } from "./service-request-auth.js";
import { PostgresPlayerAccountIdentityStore } from "./postgres-player-account-identity-store.js";
import { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";
import { PostgresAdmissionStore } from "./postgres-admission-store.js";
import { createAesGcmReservationTokenProtector } from "./reservation-token-protector.js";
import { createJoseAdmissionGrantIssuer, createJoseAdmissionGrantVerifier } from "./jose-admission.js";
import { createDedicatedServerAdmissionHttpHandler } from "./dedicated-server-admission-http-handler.js";
import { createReservationIssuer } from "./reservation-issuer.js";
import { createTrustedReservationCommandResolver } from "./trusted-reservation-command.js";
import { createReservationIssueGateway } from "./reservation-issue-gateway.js";
import { createReservationIssueHttpHandler } from "./reservation-issue-http-handler.js";
import { createPlayerAdmissionHttpHandler } from "./player-admission-http-handler.js";
import { createMatchAllocationHttpHandler } from "./match-allocation-http-handler.js";
import { createDedicatedServerMatchLifecycleHttpHandler } from "./dedicated-server-match-lifecycle-http-handler.js";
import { PostgresMatchLifecycleStore } from "./postgres-match-lifecycle-store.js";
import { PostgresMatchmakingTicketStore } from "./postgres-matchmaking-ticket-store.js";
import { createMatchmakingTicketHttpHandler } from "./matchmaking-ticket-http-handler.js";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import { createDedicatedServerHeartbeatHttpHandler } from "./dedicated-server-heartbeat-http-handler.js";
import { createDedicatedServerControlHttpHandler } from "./dedicated-server-control-http-handler.js";
import { PostgresProviderOperationStore } from "./postgres-provider-operation-store.js";
import { PostgresProviderProvisioningStore } from "./postgres-provider-provisioning-store.js";
import { PostgresProviderWorkerRegistry } from "./postgres-provider-worker-registry.js";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";
import { createCommunityAgentHttpHandler } from "./community-agent-http-handler.js";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

export interface PostgresApiRuntimeConfig {
  pool: Pool;
  publicOrigin: string;
  allowedOrigins: readonly string[];
  steamPublisherApiKey: string;
  steamAppId: number;
  appleIdTokenAudience?: string;
  googleIdTokenAudience?: string;
  sessionBindingPepper: string;
  csrfSecret: string;
  steamRateLimitPepper: string;
  sessionRateLimitPepper: string;
  accountLinkRateLimitPepper: string;
  communityAgentRateLimitPepper: string;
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
  serverHeartbeatMaxAgeSeconds: number;
  serverProvisioningTimeoutSeconds: number;
  dedicatedServerServiceKeys: Array<{ keyId: string; serverInstanceId: string; secret: string }>;
  getTrustedClientKey(request: IncomingMessage, socket: Socket): string;
  cookieName?: string;
  cookieSameSite?: "Strict" | "Lax";
  steamTicketFetcher?: typeof fetch;
  steamOpenIdManagerOrigin?: string;
  steamOpenIdFetcher?: typeof fetch;
}

/**
 * Composes authentication and the private Steam-backed reservation issuance
 * route. The caller owns the Pool and must apply migrations beforehand.
 * This function is async because the ES256 private key is imported before
 * the runtime can accept requests.
 */
export async function createPostgresApiRuntime(config: PostgresApiRuntimeConfig) {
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
    ...(config.steamTicketFetcher ? { fetcher: config.steamTicketFetcher } : {}),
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

  if (config.steamOpenIdManagerOrigin && !origins.includes(config.steamOpenIdManagerOrigin)) {
    throw new TypeError("STEAM_OPENID_MANAGER_ORIGIN must also be present in ALLOWED_ORIGINS.");
  }
  const steamOpenIdChallenges = config.steamOpenIdManagerOrigin
    ? new PostgresSteamOpenIdChallengeStore(config.pool)
    : undefined;
  const steamOpenIdVerifier = steamOpenIdChallenges
    ? new SteamOpenIdVerifier({
        nonceStore: steamOpenIdChallenges,
        ...(config.steamOpenIdFetcher ? { fetcher: config.steamOpenIdFetcher } : {}),
      })
    : undefined;
  const steamOpenIdHandler = steamOpenIdChallenges && steamOpenIdVerifier && config.steamOpenIdManagerOrigin
    ? createSteamOpenIdHttpHandler({
        service: steamAuth,
        challenges: steamOpenIdChallenges,
        verifier: steamOpenIdVerifier,
        rateLimit: steamAuthRateLimit,
        publicOrigin: config.publicOrigin,
        managerOrigin: config.steamOpenIdManagerOrigin,
        cookieName,
        cookieSameSite: config.cookieSameSite,
      })
    : undefined;

  const sessionRateLimit = new PostgresSessionRateLimiter(config.pool, {
    clientKeyHashPepper: config.sessionRateLimitPepper,
    getTrustedClientKey: request => request.headers.get("x-psz-runtime-client-key") ?? "",
  });

  const communityAgentStore = new PostgresCommunityAgentStore(config.pool, {
    rateLimitPepper: config.communityAgentRateLimitPepper,
  });
  const communityAgentHandler = createCommunityAgentHttpHandler({
    store: communityAgentStore,
    authenticate,
    verifyCsrf: async (request, session) => csrf.verify(request, session),
    allowedOrigins: origins,
    getTrustedClientKey: request => request.headers.get("x-psz-runtime-client-key") ?? "",
  });

  const accountLinkRateLimit = new PostgresAccountLinkRateLimiter(config.pool, {
    clientKeyHashPepper: config.accountLinkRateLimitPepper,
    getTrustedClientKey: request => request.headers.get("x-psz-runtime-client-key") ?? "",
  });
  const appleIdTokenVerifier = config.appleIdTokenAudience
    ? new OidcIdTokenVerifier({ provider: "apple", audience: config.appleIdTokenAudience })
    : undefined;
  const googleIdTokenVerifier = config.googleIdTokenAudience
    ? new OidcIdTokenVerifier({ provider: "google", audience: config.googleIdTokenAudience })
    : undefined;
  const mobileAuthChallenges = new PostgresMobileAuthChallengeStore(config.pool);
  const oidcAccounts = new PostgresOidcAccountStore(config.pool);
  const appleMobileAuth = appleIdTokenVerifier
    ? createMobileAuthService({
        provider: "apple",
        verifier: appleIdTokenVerifier,
        challenges: mobileAuthChallenges,
        accounts: oidcAccounts,
        sessions,
      })
    : undefined;
  const googleMobileAuth = googleIdTokenVerifier
    ? createMobileAuthService({
        provider: "google",
        verifier: googleIdTokenVerifier,
        challenges: mobileAuthChallenges,
        accounts: oidcAccounts,
        sessions,
      })
    : undefined;
  const mobileAuthAppleHandler = appleMobileAuth
    ? createMobileAuthHttpHandler({
        provider: "apple",
        service: appleMobileAuth,
        rateLimit: steamAuthRateLimit,
        allowedOrigins: origins,
        cookieName,
        cookieSameSite: config.cookieSameSite,
      })
    : undefined;
  const mobileAuthGoogleHandler = googleMobileAuth
    ? createMobileAuthHttpHandler({
        provider: "google",
        service: googleMobileAuth,
        rateLimit: steamAuthRateLimit,
        allowedOrigins: origins,
        cookieName,
        cookieSameSite: config.cookieSameSite,
      })
    : undefined;

  const accountLinking = createAccountIdentityLinkingService({
    store: new PostgresAccountIdentityLinkStore(config.pool),
    platformVerifiers: {
      steam: steamVerifier,
      ...(appleIdTokenVerifier ? { apple: appleIdTokenVerifier } : {}),
      ...(googleIdTokenVerifier ? { google: googleIdTokenVerifier } : {}),
    },
  });

  const admissionStore = new PostgresAdmissionStore(config.pool, config.serverHeartbeatMaxAgeSeconds);
  const allocationStore = new PostgresMatchAllocationStore(
    config.pool,
    config.serverHeartbeatMaxAgeSeconds,
  );
  const matchmakingTicketStore = new PostgresMatchmakingTicketStore(config.pool);
  const matchmakingTicketHandler = createMatchmakingTicketHttpHandler({
    authenticate,
    verifyCsrf: async (request, session) => csrf.verify(request, session),
    rateLimit: sessionRateLimit,
    allowedOrigins: origins,
    store: matchmakingTicketStore,
  });
  const dedicatedServerRegistry = new PostgresDedicatedServerRegistry(config.pool);
  const providerOperationStore = new PostgresProviderOperationStore(config.pool);
  const providerProvisioningStore = new PostgresProviderProvisioningStore(config.pool);
  const providerWorkerRegistry = new PostgresProviderWorkerRegistry(config.pool);
  const dedicatedServerHeartbeatHandler = createDedicatedServerHeartbeatHttpHandler({
    registry: dedicatedServerRegistry,
  });
  const matchLifecycleStore = new PostgresMatchLifecycleStore(
    config.pool,
    config.serverHeartbeatMaxAgeSeconds,
  );
  const dedicatedServerMatchLifecycleHandler = createDedicatedServerMatchLifecycleHttpHandler({
    store: matchLifecycleStore,
  });
  const platformIdentityStore = new PostgresPlayerAccountIdentityStore(config.pool);
  const tokenProtector = createAesGcmReservationTokenProtector(config.admissionTokenEncryptionKey);
  const grantSigner = await createJoseAdmissionGrantIssuer({
    privateKeyPem: config.admissionGrantPrivateKeyPem,
    keyId: config.admissionGrantKeyId,
    issuer: config.admissionGrantIssuer,
    audience: config.admissionGrantAudience,
    maxGrantLifetimeSeconds: config.admissionGrantLifetimeSeconds,
  });
  const reservationIssuer = createReservationIssuer({
    store: admissionStore,
    signer: grantSigner,
    tokenProtector,
    issuer: config.admissionGrantIssuer,
    audience: config.admissionGrantAudience,
    grantLifetimeSeconds: config.admissionGrantLifetimeSeconds,
    protocolVersion: config.admissionProtocolVersion,
  });
  if (Boolean(config.serverOrchestratorServiceKeyId) !== Boolean(config.serverOrchestratorServiceSecret)) {
    throw new TypeError("Server orchestrator service key ID and secret must be configured together.");
  }
  const serviceKeys: Record<string, { secret: string; principalId: string; permissions: string[] }> = {
    [config.matchmakerServiceKeyId]: {
      secret: config.matchmakerServiceSecret,
      principalId: "matchmaker",
      permissions: ["reservation:issue", "match:allocate"],
    },
  };
  if (config.serverOrchestratorServiceKeyId && config.serverOrchestratorServiceSecret) {
    if (Object.hasOwn(serviceKeys, config.serverOrchestratorServiceKeyId)) {
      throw new TypeError("Server orchestrator service key ID must be unique.");
    }
    serviceKeys[config.serverOrchestratorServiceKeyId] = {
      secret: config.serverOrchestratorServiceSecret,
      principalId: "server-orchestrator",
      permissions: ["server:register", "server:maintenance", "server:drain", "server:terminate", "server:credential:rotate", "server:provisioning:read", "server:provisioning:retry"],
    };
  }
  const serviceNonceStore = new PostgresServiceRequestNonceStore(config.pool);
  const serviceAuthenticator = createServiceRequestAuthenticator({
    keys: serviceKeys,
    nonceStore: serviceNonceStore,
  });
  const dedicatedServerControlHandler = config.serverOrchestratorServiceKeyId && config.serverOrchestratorServiceSecret
    ? createDedicatedServerControlHttpHandler({
        authenticator: serviceAuthenticator,
        registry: dedicatedServerRegistry,
        operations: providerOperationStore,
        provisioning: providerProvisioningStore,
        workers: providerWorkerRegistry,
        staleAfterSeconds: config.serverHeartbeatMaxAgeSeconds,
        provisioningTimeoutSeconds: config.serverProvisioningTimeoutSeconds,
      })
    : undefined;
  const trustedCommandResolver = createTrustedReservationCommandResolver({
    platformVerifiers: { steam: steamVerifier },
    accounts: platformIdentityStore,
    allocations: allocationStore,
  });
  const reservationGateway = createReservationIssueGateway({
    authenticator: serviceAuthenticator,
    resolveTrustedCommand: trustedCommandResolver,
    issuer: reservationIssuer,
  });
  const reservationIssueHandler = createReservationIssueHttpHandler({
    gateway: reservationGateway,
  });

  const playerAdmissionIssueHandler = createPlayerAdmissionHttpHandler({
    authenticate,
    verifyCsrf: async (request, session) => csrf.verify(request, session),
    rateLimit: sessionRateLimit,
    allowedOrigins: origins,
    identities: platformIdentityStore,
    allocations: allocationStore,
    issuer: reservationIssuer,
    protocolVersion: config.admissionProtocolVersion,
  });

  const matchAllocationHandler = createMatchAllocationHttpHandler({
    authenticator: serviceAuthenticator,
    store: allocationStore,
  });

  const grantPublicKeyPem = createPublicKey(config.admissionGrantPrivateKeyPem)
    .export({ type: "spki", format: "pem" }).toString();
  const grantVerifier = await createJoseAdmissionGrantVerifier({
    publicKeyPem: grantPublicKeyPem,
    issuer: config.admissionGrantIssuer,
    audience: config.admissionGrantAudience,
  });
  const dedicatedServerAdmissionHandler = createDedicatedServerAdmissionHttpHandler({
    registry: dedicatedServerRegistry,
    nonceStore: serviceNonceStore,
    verifier: grantVerifier,
    store: admissionStore,
    policy: {
      issuer: config.admissionGrantIssuer,
      audience: config.admissionGrantAudience,
      maxGrantLifetimeSeconds: config.admissionGrantLifetimeSeconds,
      clockSkewSeconds: 5,
    },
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
    enabledProviders: [
      "steam",
      ...(appleIdTokenVerifier ? ["apple" as const] : []),
      ...(googleIdTokenVerifier ? ["google" as const] : []),
    ],
  });

  const application = createApiHttpApplication({
    steamAuth: steamAuthHandler,
    ...(steamOpenIdHandler ? { steamOpenId: steamOpenIdHandler } : {}),
    ...(mobileAuthAppleHandler ? { mobileAuthApple: mobileAuthAppleHandler } : {}),
    ...(mobileAuthGoogleHandler ? { mobileAuthGoogle: mobileAuthGoogleHandler } : {}),
    sessions: sessionHandler,
    accountLinks: accountLinkHandler,
    reservationIssue: reservationIssueHandler,
    playerAdmissionIssue: playerAdmissionIssueHandler,
    matchAllocation: matchAllocationHandler,
    dedicatedServerMatchLifecycle: dedicatedServerMatchLifecycleHandler,
    matchmakingTickets: matchmakingTicketHandler,
    dedicatedServerHeartbeat: dedicatedServerHeartbeatHandler,
    dedicatedServerControl: dedicatedServerControlHandler,
    dedicatedServerAdmission: dedicatedServerAdmissionHandler,
    communityAgent: communityAgentHandler,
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
    services: { sessions, steamAuth, accountLinking, ...(appleMobileAuth ? { appleMobileAuth } : {}), ...(googleMobileAuth ? { googleMobileAuth } : {}), reservationIssuer, reservationGateway, grantVerifier },
    stores: { sessionStore, admissionStore, allocationStore, matchLifecycleStore, matchmakingTicketStore, platformIdentityStore, dedicatedServerRegistry, providerOperationStore, providerProvisioningStore, providerWorkerRegistry, mobileAuthChallenges, oidcAccounts, communityAgentStore, ...(steamOpenIdChallenges ? { steamOpenIdChallenges } : {}) },
  };
}
