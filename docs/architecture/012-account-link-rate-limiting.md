# Account-link rate limiting

## Design

`PostgresAccountLinkRateLimiter` implements the HTTP adapter's rate-limit contract using PostgreSQL as shared state. Each request atomically increments two fixed-window buckets:

- an account scope, keyed by SHA-256(account ID);
- a client scope, keyed by SHA-256(trusted client key).

The raw client key is never stored. A deployment may configure a high-entropy `clientKeyHashPepper`; keep it in backend secret configuration and use the same value across all backend instances.

Default limits per 60-second window:

| Action | Per account | Per client |
|---|---:|---:|
| Start challenge | 3 | 30 |
| Complete challenge | 5 | 60 |

All thresholds and the window duration are configurable within bounded ranges. The database clock determines the fixed-window boundary. Concurrent requests use one PostgreSQL upsert statement; the returned decision is based on both updated scopes.

## Trusted client key

The application must provide `getTrustedClientKey(request)`. It must derive the key from a trusted runtime socket address or from forwarding metadata that a trusted reverse proxy strips and rewrites. Never trust arbitrary client-supplied `X-Forwarded-For`, `Forwarded`, or similar headers.

The HTTP adapter fails closed (503) if the limiter throws. A deployment should therefore monitor PostgreSQL availability and keep the limiter on the same durable database used by the application.

## Migration and cleanup

Apply migration 008 after migrations 001–007. The bounded PostgreSQL maintenance CLI deletes old fixed-window rows and expired account-link/account-unlink challenges. It is explicit and does not schedule itself; deployments must schedule `npm run maintenance -- --apply` from a trusted external scheduler. See architecture document [024](024-postgres-maintenance.md). The method defaults to one day of retention and validates the requested retention period.

## Limits

- This is a fixed-window limiter; traffic can burst around a window boundary. Use a token bucket or sliding-window design if a stricter burst profile is required.
- It does not identify the real client IP itself. That is an explicit deployment responsibility.
- No scheduler, production database, proxy configuration, or live deployment is included in this repository.