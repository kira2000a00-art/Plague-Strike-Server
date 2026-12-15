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
- `SESSION_BINDING_PEPPER`, `CSRF_SECRET`, `STEAM_RATE_LIMIT_PEPPER`, `SESSION_RATE_LIMIT_PEPPER`, `ACCOUNT_LINK_RATE_LIMIT_PEPPER`: independent secrets of at least 32 UTF-8 bytes.
- Optional `HOST` (default `127.0.0.1`), `PORT` (default `8080`), `PG_POOL_MAX` (default `10`).

Never commit real environment values. Keep production secrets in a secret manager.

## Database and migrations

The process checks that PostgreSQL accepts a query before opening the HTTP listener. It does not verify that all migrations are applied and does not apply migrations automatically. Apply reviewed migrations 001–013 as a separate deployment step before starting the service.

## TLS and network boundary

The Node API listener speaks plain HTTP. It is intended to be reachable only by a local TLS-terminating reverse proxy or a private container network. The default bind address is loopback (`127.0.0.1`) so a local proxy can reach it without exposing the application port on public interfaces.

Container deployments where the proxy is a separate container must explicitly set `HOST=0.0.0.0` and enforce a private network/security-group boundary: do not publish the API container port publicly. The proxy must terminate HTTPS, reject invalid TLS, and forward only to the private API listener. Do not treat `PUBLIC_ORIGIN` as TLS; it is only the canonical external origin used when constructing requests.

PostgreSQL TLS is enabled or disabled explicitly; when enabled, certificate verification remains on.

## Browser CORS

The API responds to browser CORS requests only for exact HTTPS origins listed in `ALLOWED_ORIGINS`. Credentialed requests are supported with an exact allow-origin value; wildcard origins are never used. Preflight permits only GET and POST, and only Authorization, Content-Type, and X-PSZ-CSRF request headers. CORS is not a substitute for session authentication or CSRF verification.

## Client identity and rate limits

The bootstrap uses the TCP peer address for rate-limit client identity and ignores forwarded headers. This prevents spoofed forwarding headers but, behind a reverse proxy, may group all users under the proxy address. Before production behind a proxy, replace the resolver with a narrowly configured trusted-proxy-chain implementation. Do not enable arbitrary `X-Forwarded-For` trust.

## Build and run

- `npm run build` compiles TypeScript to `dist/`.
- `npm start` runs the compiled process.
- `npm run dev` runs the TypeScript entrypoint for local development.

The bootstrap is covered by configuration unit tests and CI type-checking. No live PostgreSQL, Steam Publisher API, TLS terminator, or production deployment is implied by those tests.
