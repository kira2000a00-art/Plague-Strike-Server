# Community Agent Rate Limiting, Abuse Protection & Distributed Concurrency Audit

**Status:** Source audit only; no implementation changes.
**Repository/ref:** `kira2000a00-art/Plague-Strike-Server` / `fix/community-agent-owner-api`
**Scope:** Rate-limit policy, fixed-window semantics, PostgreSQL concurrency, trusted client identity boundary, abuse paths, retention/cleanup and tests.
**Out of scope:** Live load tests, database catalog inspection, deployment proxy configuration, runtime changes, migrations and production validation.

## Executive findings

1. **The rate limiter is PostgreSQL-backed and concurrency-safe for a shared database.** Each request computes a scope hash and uses one `INSERT ... ON CONFLICT DO UPDATE` statement against a primary key containing scope, action and window start. Concurrent API instances using the same PostgreSQL database serialize the counter increment through the unique-key conflict path; the counter is not an in-process map.
2. **The windows are fixed, not sliding.** `date_bin(window, clock_timestamp(), epoch)` creates epoch-aligned buckets. A caller can spend its full quota immediately before a boundary and another full quota immediately after it. Thus a nominal 120-per-60-second limit can admit nearly 240 requests in a short boundary-crossing interval. This is not a race-condition bypass; it is fixed-window behavior.
3. **Invalid Agent bearer credentials are not rate-limited by this handler.** The handler calls `authenticateAgent()` before it obtains the credential ID and before the per-credential heartbeat/poll/ACK/result limits. Failed token guesses therefore do not reach any Community Agent rate-limit bucket. This leaves an unauthenticated database-work amplification path; upstream infrastructure throttling was not verified.
4. **Enrollment brute-force attempts are limited only by trusted client identity.** A well-formed enrollment request consumes the `pairing_redeem` client bucket (10 per configured window) before digest lookup/redemption. No account or per-challenge bucket is used at this point. The pairing code itself has 256 bits of random entropy, but client-key rotation or a distributed source can bypass a per-client ceiling.
5. **Owner write actions have account and client ceilings.** Owner command: 30/account and 60/client per window. Credential revoke: 5/account and 10/client. Credential rotate: 3/account and 6/client. Pairing creation: 3/account and 20/client. Agent heartbeat, poll, ACK and result each have 120/credential limits. Defaults use a 60-second window; constructor allows 10–3600 seconds.
6. **Owner list/detail GET routes have no Community Agent-specific rate limit in the inspected handler.** List responses are capped at 100 rows, but repeated authenticated reads are not throttled here.
7. **The rate-limit table has an expiry index but no Community Agent cleanup task in the inspected maintenance allowlist.** `community_agent_rate_limit_buckets` rows can accumulate indefinitely. The maintenance task list cleans several other rate-limit tables, but not this one. The same reviewed allowlist does not include expired Community Agent pairing challenge cleanup.
8. **Trusted client identity is injected by the Node adapter, not accepted from the caller's `x-psz-runtime-client-key` header.** The adapter strips that inbound header and sets a new value from the configured resolver. It fails closed with 503 if the resolver throws or returns an invalid value. The actual proxy/IP trust policy is supplied externally through runtime configuration and cannot be certified from these source files.
9. **Rate-limit decisions are separate database calls from the protected operation.** This is acceptable for a throttle, not an atomic business invariant: a request can consume a quota slot and then fail validation or lose a race. Account and client checks are also two separate calls, not one transaction. The first counter can increment even if the second denies.
10. **The limiter does not emit a `Retry-After` header or a reset timestamp.** Clients receive a generic 429 response only. The current API does not communicate when the fixed bucket resets.
11. **No source-backed evidence establishes global protection against volumetric denial of service.** Application rate limits are per scope/action; network-layer controls, connection admission, WAF policy, database pool saturation behavior and production proxy throttling were not inspected or load-tested.

## Sources inspected

- `src/community-agent-http-handler.ts` — pairing creation, enrollment, Agent authentication and per-credential rate-limit ordering.
- `src/community-server-owner-http-handler.ts` — owner write limits, client-key fallback, unthrottled read routes.
- `src/postgres-community-agent-store.ts` — window configuration, scope hashing and atomic PostgreSQL upsert.
- `src/node-api-server.ts` — trusted client-key injection, body limits, request/header timeouts.
- `src/node-api-server.test.ts` — caller-supplied runtime client-key header stripping.
- `migrations/056_community_agent_fencing_and_rate_limits.sql` — rate-limit bucket table, primary key and expiry index.
- `migrations/067_community_agent_owner_command_rate_limit.sql` and `migrations/068_community_agent_credential_lifecycle.sql` — owner action values.
- `src/postgres-maintenance.ts` — current cleanup allowlist.
- `src/maintenance.ts` — maintenance CLI entry point; not evidence of a continuously running scheduler.
- `src/postgres-api-runtime.ts` — shared Community Agent Store and trusted client resolver wiring.

## Configured limits

All values below are per configured fixed window; the Store default is 60 seconds.

| Endpoint/action | Scope | Limit |
|---|---|---:|
| Pairing challenge creation | Account | 3 |
| Pairing challenge creation | Trusted client | 20 |
| Enrollment redemption | Trusted client | 10 |
| Agent heartbeat | Credential | 120 |
| Agent command poll | Credential | 120 |
| Agent command ACK | Credential | 120 |
| Agent command result | Credential | 120 |
| Owner command creation | Account | 30 |
| Owner command creation | Trusted client | 60 |
| Owner credential revoke | Account | 5 |
| Owner credential revoke | Trusted client | 10 |
| Owner credential rotate | Account | 3 |
| Owner credential rotate | Trusted client | 6 |

The Store validates caller-supplied limits to the range 1–10,000 and the window to 10–3,600 seconds. Current handler values are hardcoded; no per-action configuration surface was identified in the inspected runtime.

## PostgreSQL algorithm and distributed behavior

The Store:
1. Validates scope type, action, scope value, max request count.
2. Computes SHA-256 over `rateLimitPepper || NUL || scopeValue`; the raw account/client/credential scope is not written into the bucket table.
3. Computes a fixed bucket start using `date_bin(make_interval(secs => window), clock_timestamp(), epoch)`.
4. Inserts the bucket with count 1, or atomically increments the existing row using `ON CONFLICT ... DO UPDATE`.
5. Returns `request_count <= maxRequests`.

Migration 056 defines primary key:
`(scope_type, scope_hash, action, window_started_at)`.

This is suitable for multiple API processes sharing the same PostgreSQL primary/write database. It is not a cross-database or cross-region global limiter if deployments use independent databases. No in-memory fallback exists in this Store method; database errors propagate and handlers generally return 503 rather than silently allowing the request.

### Fixed-window boundary example

For a 60-second window and limit 120:
- 120 requests may be accepted just before the epoch-aligned bucket changes.
- Another 120 may be accepted immediately after the next bucket begins.
- The two groups can occur much closer together than 60 seconds.

If a strict rolling 60-second ceiling is required, use a sliding-window/log or token-bucket design, or a carefully defined two-window approximation. Do not describe the current fixed-window implementation as a strict 120 requests in every rolling 60-second interval.

## Request-path and abuse findings

### Pairing creation

- Owner session authentication and cookie CSRF/Origin checks occur before the limits.
- JSON validation occurs before rate limiting.
- Account bucket is checked first; client bucket is checked only if the account bucket allows.
- A pairing code is 32 random bytes encoded base64url, with a `pszp_` prefix.
- The pairing code is returned once; only its digest is stored.
- The account limit restricts repeated challenge generation per account; client limit adds a shared source ceiling.

### Enrollment redemption

- Body and token/code formats are validated before rate limiting.
- A well-formed request consumes the trusted-client `pairing_redeem` bucket before database redemption.
- Invalid code attempts with valid syntax are therefore counted.
- Malformed requests (wrong shape or invalid code syntax) are rejected before this rate limit.
- There is no account scope because the owner account is not known until a valid pairing digest resolves.
- There is no challenge-digest scope, so a caller with many source identities can distribute guesses. The 256-bit code entropy materially reduces guessing feasibility, but does not replace request-volume protection.
- The pairing challenge row lock and one-time consume enforce redemption correctness independently of rate limiting.

### Agent authenticated routes

- Bearer token authentication occurs before per-credential rate limiting.
- Valid credentials are limited separately for heartbeat, poll, ACK and result.
- Malformed but authenticated requests consume the corresponding limit because rate limiting precedes JSON body parsing on these routes.
- Invalid/missing bearer tokens return before rate limiting. This is the clearest abuse-control gap: arbitrary invalid tokens can cause digest computation and an authentication SQL query without consuming a Community Agent bucket.
- Credential limits do not protect against a flood of distinct valid credentials or invalid credentials. Upstream network/client throttles are not established by this source audit.

### Owner routes

- Command creation, revoke and rotate have account plus trusted-client limits.
- The owner handler's client-key helper can fall back to an account-scoped synthetic key if its resolver fails. In the actual Node runtime, however, the Node adapter resolves and injects the trusted key before dispatch and returns 503 on resolver failure. Therefore the fallback is not evidence that the production Node path safely operates without its trusted identity resolver.
- List and detail GET routes are authenticated and owner-scoped, with list page size capped at 100, but have no rate-limit call in this handler.
- Owner request rate-limit counters are consumed before the Store performs ownership lookup. Requests for nonexistent or another owner's server can consume the caller's quota; this is safe against privilege escalation but can allow self-inflicted quota exhaustion.

## Trusted client identity boundary

- Node adapter removes any inbound `x-psz-runtime-client-key` header and calls the configured `getTrustedClientKey(incoming, socket)` resolver.
- It validates the returned string (1–512 chars), then injects it into the internal Fetch Request.
- If resolution fails or returns invalid data, the adapter returns 503 and does not dispatch the request.
- The adapter also validates request target against configured public origin, caps headers, request body and request timeouts.
- The test file includes a caller-supplied spoofed header and verifies the handler sees the resolver-derived value instead.
- The resolver's actual implementation is injected by deployment configuration; the source reviewed here does not prove how it parses proxy headers, which proxy hops are trusted, whether direct internet access to the app listener is blocked, or whether the edge overwrites forwarded headers. These must be verified in deployment configuration and infrastructure tests.
- If the resolver trusts arbitrary `X-Forwarded-For` or equivalent client-controlled headers, an attacker could rotate the client bucket identity. Do not assume that is happening; the trust chain is simply outside this source audit.

## Retention and storage growth

Migration 056 creates `community_agent_rate_limit_expiry_idx` on `window_started_at`, but an index does not delete expired buckets.

The inspected `src/postgres-maintenance.ts` allowlist includes cleanup for Steam auth, session and account-link rate-limit buckets, but no `community_agent_rate_limit_buckets` task. No deletion of Community Agent rate-limit buckets was found in the inspected maintenance entry point. As a result, the table has no source-visible retention path and can grow with every distinct scope/action/window tuple.

The same allowlist does not include `community_agent_pairing_challenges`; expired/consumed/revoked challenge retention is a separate lifecycle concern already identified in audit 086. Do not delete challenges or rate-limit rows ad hoc without an approved retention, incident-investigation and replay/idempotency policy.

## Test coverage and gaps

### Verified in source

- Node adapter test exercises removal of caller-provided `x-psz-runtime-client-key` and injection of the trusted resolver's value.
- Existing Community Agent PostgreSQL integration test exercises enrollment, ownership, credential lifecycle and command races, but the inspected test body does not assert fixed-window boundaries or concurrent rate-limit increments.
- Store algorithm uses a single atomic PostgreSQL upsert; this is a source-level concurrency assessment, not a measured load result.

### Missing tests

1. Concurrent requests from multiple Store instances/connections against the same bucket: assert exactly the configured number are allowed.
2. Fixed-window boundary test: document/verify expected burst behavior; if unacceptable, replace the algorithm.
3. Invalid bearer flood: verify the chosen pre-auth/IP/network limiter prevents unbounded auth SQL work.
4. Enrollment code guessing across multiple trusted client keys; consider per-challenge and global abuse controls.
5. Owner GET list/detail rate limits or an explicit decision that edge/session throttles are sufficient.
6. Maintenance deletion of old Community Agent rate-limit buckets, bounded batch behavior and safe concurrent replicas.
7. Ensure cleanup does not delete current or near-current windows and does not race bucket upserts incorrectly.
8. Production trusted-proxy integration test: spoof forwarded headers from an untrusted peer and verify client identity cannot be forged.
9. Verify multiple API instances share one authoritative PostgreSQL limiter and fail closed during database unavailability.
10. Verify 429 responses include a documented retry/reset contract if clients need deterministic backoff.

## Required corrective work (not performed)

**Priority 0 — before exposing Agent API broadly**
- Add a pre-authentication abuse control for invalid/missing Agent bearer credentials, based on a trusted client identity and/or network edge. It must not depend on a valid credential ID.
- Verify the deployment's trusted-proxy chain and ensure the API listener cannot be reached in a way that bypasses the trusted edge.
- Add multi-connection tests for the PostgreSQL limiter and authentication flood behavior.

**Priority 1 — operational stability**
- Add a bounded retention task for `community_agent_rate_limit_buckets` with a documented retention period and index-backed deletion batches.
- Decide whether owner GET routes require account/client throttles.
- Document fixed-window boundary burst semantics or adopt a sliding/token-bucket limiter if strict rolling ceilings are required.
- Add `Retry-After` or a stable reset-time field to 429 responses if the client contract needs it.

**Priority 2 — defense in depth**
- Consider a per-challenge digest bucket for enrollment attempts in addition to the client bucket, without persisting raw pairing codes.
- Consider a global service-level ceiling for enrollment and invalid authentication to protect PostgreSQL during distributed floods.
- Add metrics for allowed/denied counts, DB latency, bucket table growth and rate-limit query failures; never emit raw tokens, pairing codes or raw scope values.
- Keep business authorization, one-time challenge consumption and command idempotency independent of rate-limit counters.

## Verification boundary

- The listed branch source files and migrations were fetched and inspected.
- No code or SQL migration was changed.
- No tests, typecheck, build, CI, live database, load test, proxy configuration or VPS deployment was run.
- No claim is made that the current deployment has or lacks a WAF, edge rate limit, trusted proxy or global traffic ceiling.
- This is a source-level architecture audit, not a penetration test or production capacity certification.
