# 022 — API process bootstrap and operational startup

## Scope

`src/server.ts` is the executable process entrypoint. It parses environment configuration, creates a PostgreSQL pool, verifies database connectivity with `SELECT 1`, composes the existing API runtime, starts the Node HTTP listener, and closes the listener and pool on SIGINT/SIGTERM.

This is a process bootstrap, not a deployment. It does not provision PostgreSQL, configure a reverse proxy/TLS certificate, run migrations, or create Steam credentials.

## Required environment

- `DATABASE_URL`: PostgreSQL connection URL.
- `DATABASE_SSL`: explicitly `true` or `false`; production must use `true`.
- `DATABASE_SSL_CA`: optional PEM CA certificate when using a private database CA.
- `PUBLIC_ORIGIN`: exact public HTTPS origin of the API.
- `ALLOWED_ORIGINS`: comma-separated exact HTTPS browser origins.
- `STEAM_PUBLISHER_API_KEY`, `STEAM_APP_ID`.
- `ADMISSION_GRANT_PRIVATE_KEY_PEM`, `ADMISSION_GRANT_KEY_ID`, `ADMISSION_GRANT_ISSUER`, `ADMISSION_GRANT_AUDIENCE`.
- `ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64`: canonical Base64 encoding of a dedicated 32-byte AES-256-GCM key; do not reuse the JWT signing key.
- `MATCHMAKER_SERVICE_KEY_ID`, `MATCHMAKER_SERVICE_SECRET`: service-to-service HMAC credentials; the configured matchmaker principal receives `reservation:issue` and `match:allocate`.
- Optional `DEDICATED_SERVER_SERVICE_KEYS_JSON`: JSON array of objects with exactly `keyId`, `serverInstanceId` (UUID from `server_instances`), and `secret` (at least 32 UTF-8 bytes). Each key is bound to that server ID and receives only `admission:redeem`; use overlapping key IDs for controlled rotation.
- Optional pair `SERVER_ORCHESTRATOR_SERVICE_KEY_ID` and `SERVER_ORCHESTRATOR_SERVICE_SECRET`: both must be present together. The separate orchestrator principal receives only `server:register`, `server:maintenance`, `server:drain`, and `server:terminate`. Without the pair, lifecycle control routes are not composed and return 404.
- Optional `ADMISSION_GRANT_LIFETIME_SECONDS` (default `90`, range 1–300), `ADMISSION_PROTOCOL_VERSION` (default `1`), `SERVER_HEARTBEAT_MAX_AGE_SECONDS` (default `30`, range 5–3600), and `SERVER_PROVISIONING_TIMEOUT_SECONDS` (default `300`, range 30–3600).
- `SESSION_BINDING_PEPPER`, `CSRF_SECRET`, `STEAM_RATE_LIMIT_PEPPER`, `SESSION_RATE_LIMIT_PEPPER`, `ACCOUNT_LINK_RATE_LIMIT_PEPPER`: independent secrets of at least 32 UTF-8 bytes.
- Optional `HOST` (default `127.0.0.1`), `PORT` (default `8080`), `PG_POOL_MAX` (default `10`), and `TRUSTED_PROXY_IPS` (comma-separated exact IP addresses; empty by default).

Never commit real environment values. Keep production secrets in a secret manager.

## Database and migrations

The process checks that PostgreSQL accepts a query before opening the HTTP listener. It does not verify that all migrations are applied and does not apply migrations automatically. Apply reviewed migrations 001–015 as a separate deployment step before starting the service.

## TLS and network boundary

The Node API listener speaks plain HTTP. It is intended to be reachable only by a local TLS-terminating reverse proxy or a private container network. The default bind address is loopback (`127.0.0.1`) so a local proxy can reach it without exposing the application port on public interfaces.

Container deployments where the proxy is a separate container must explicitly set `HOST=0.0.0.0` and enforce a private network/security-group boundary: do not publish the API container port publicly. The proxy must terminate HTTPS, reject invalid TLS, and forward only to the private API listener. Do not treat `PUBLIC_ORIGIN` as TLS; it is only the canonical external origin used when constructing requests.

PostgreSQL TLS is enabled or disabled explicitly; when enabled, certificate verification remains on.

## Browser CORS

The API responds to browser CORS requests only for exact HTTPS origins listed in `ALLOWED_ORIGINS`. Credentialed requests are supported with an exact allow-origin value; wildcard origins are never used. Preflight permits only GET and POST, and only Authorization, Content-Type, and X-PSZ-CSRF request headers. CORS is not a substitute for session authentication or CSRF verification.

## Client identity and rate limits

By default, the bootstrap uses the TCP peer address and ignores all forwarding headers. This is the safe behavior when the API is directly reachable or when proxy identity is not configured.

If the API is behind one or more reverse proxies, set `TRUSTED_PROXY_IPS` to the exact IP addresses of every proxy hop that may appear in the forwarding chain. CIDR ranges, hostnames, and ports are rejected. The resolver considers `X-Forwarded-For` only when the immediate TCP peer is on that allowlist, validates every address, walks the chain right-to-left, skips configured trusted proxies, and uses the first untrusted address as the client. Missing, malformed, overlong, or all-trusted chains fail closed. Forwarded headers from non-allowlisted peers are ignored.

The proxy must append the address it actually observed to the right side of `X-Forwarded-For`; it must not pass through a client-controlled value as the sole authoritative address. Restrict network access so only the configured proxy addresses can reach the API listener. Keep the allowlist synchronized with the deployment's static proxy addresses. If proxy addresses are dynamic, do not guess a range: design and review an explicit network trust policy before enabling forwarding-header trust.

## Build and run

- `npm run build` compiles TypeScript to `dist/`.
- `npm start` runs the compiled process.
- `npm run dev` runs the TypeScript entrypoint for local development.

The bootstrap and proxy resolver are covered by configuration, unit, and CI tests. No live PostgreSQL, Steam Publisher API, TLS terminator, or production deployment is implied by those tests.

## Private reservation issuance

The runtime registers `POST /internal/matches/allocate`, `POST /internal/reservations`, `POST /internal/admission/redeem`, and the per-server heartbeat route. When the separate orchestrator credentials are configured, it also registers server registration, stale-sweep, drain and guarded termination routes. Only the configured matchmaker service can allocate a pre-formed roster and issue reservations; only a Dedicated Server with a configured per-instance HMAC key can redeem a grant. The body contains a verified Steam ticket proof; the API resolves the linked PSZ account and current server-side allocation itself. The route is not a browser endpoint and does not enable EOS. A successful response contains a short-lived ES256 Admission Grant, persisted encrypted at rest. The redemption route verifies the signed grant, checks that its server ID matches the authenticated server principal, and atomically consumes the reservation once. It is not usable until per-server keys are provisioned. The backend now has an atomic database allocator for a pre-formed roster, but a full matchmaking ticket/party service, measured-latency matching policy, hosting-provider VM provisioning/termination, external scheduling, secure delivery of heartbeat credentials, and Unreal Dedicated Server heartbeat/drain implementation remain outside this process bootstrap.
