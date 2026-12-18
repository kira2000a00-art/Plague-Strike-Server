# Community Agent API Abuse Protection, Rate Limiting & DoS Resilience Audit

**Audit:** 099  
**Repository:** kira2000a00-art/Plague-Strike-Server  
**Branch:** fix/community-agent-owner-api  
**Status:** source-backed application and PostgreSQL abuse-control audit; residual-risk assessment and target acceptance requirements.  
**Related audits:** 075–078, 086, 090, 097–098.  
**Scope:** request admission, pre-authentication abuse, per-account/client/credential limits, pairing/enrollment, command endpoints, PostgreSQL bucket contention and retention, HTTP resource limits, connection/pool saturation, failure behavior, observability and load-test gates.

> This is a source audit, not a live DoS test, load test, database benchmark, proxy/WAF review or production capacity certification. It distinguishes current controls from proposed controls.

## 1. Executive result

The current Community Agent API has several concrete application-level abuse controls:
- PostgreSQL-backed fixed-window rate-limit buckets, shared across API instances using atomic upsert;
- HMAC-like scope obfuscation using SHA-256 over a configured pepper, a NUL separator and the scope value;
- separate account/client limits for owner pairing creation and owner command/credential lifecycle operations;
- credential-scoped limits for authenticated Agent heartbeat, poll, ACK and result routes;
- client-scoped pairing redemption limit;
- JSON request body limit of 16 KiB in the Community Agent handlers and Node adapter;
- Node HTTP server header, request and keep-alive timeouts, plus a maximum header count;
- PostgreSQL connection pool bounds and connection-acquisition timeout.

These controls are a useful baseline. They do **not** establish resilience against distributed volumetric traffic, expensive unauthenticated credential probing, request floods that reach the application before route-level limits, PostgreSQL pool exhaustion, hot-bucket contention, or unbounded historical rate-limit row growth.

**Assessment: HIGH residual risk for public production exposure until pre-authentication controls, database capacity behavior, rate-limit retention and real ingress protections are verified.** Per-account and per-credential limits do not replace global admission control, edge rate limiting, connection limits or DDoS mitigation.

## 2. Evidence and method

Reviewed on branch `fix/community-agent-owner-api`:
- `src/community-agent-http-handler.ts`
- `src/community-server-owner-http-handler.ts`
- `src/postgres-community-agent-store.ts`
- `src/postgres-api-runtime.ts`
- `src/node-api-server.ts`
- `src/server.ts`
- `src/server-config.ts`
- `src/trusted-proxy-client-key.ts`
- `migrations/056_community_agent_fencing_and_rate_limits.sql`
- `migrations/067_community_agent_owner_command_rate_limit.sql`
- `migrations/068_community_agent_credential_lifecycle.sql`
- `src/community-agent-http-handler.test.ts`
- `src/postgres-community-agent-owner.test.ts`
- `docs/architecture/075-community-agent-ci-test-coverage-audit.md`
- `docs/architecture/077-community-agent-idempotency-recovery-audit.md`
- `docs/architecture/086-community-agent-pairing-challenge-lifecycle-persistence-audit.md`
- `docs/architecture/090-community-agent-observability-security-logging-metrics-incident-response-audit.md`
- `docs/architecture/097-community-agent-security-threat-model-attack-surface-analysis.md`
- `docs/architecture/098-community-agent-secure-communication-tls-dpop-network-trust-boundary-audit.md`

### Evidence classification
- **Implemented in reviewed source:** directly visible in the inspected files.
- **Required target behavior:** proposed acceptance requirement, not a claim of implementation.
- **Unverified deployment property:** cannot be established from repository source.
- **Not tested:** no runtime, concurrency, load or failure-injection test was run as part of this audit.

## 3. Current rate-limit implementation

### 3.1 Storage and algorithm

`PostgresCommunityAgentStore.consumeRateLimit`:
1. validates scope type, action, scope value length and maximum request count;
2. derives a 64-character SHA-256 scope hash from configured pepper + NUL + scope value;
3. calculates a fixed time bucket using PostgreSQL `date_bin` and `clock_timestamp()`;
4. inserts the bucket with count 1, or atomically increments the existing row using `INSERT ... ON CONFLICT DO UPDATE`;
5. returns allowed only while the resulting count is at or below the caller-supplied limit.

The default configured window is 60 seconds. Constructor validation permits 10–3600 seconds. Because PostgreSQL performs the time calculation and upsert, multiple API instances share the same bucket state and do not rely on per-process memory.

This is a **fixed-window counter**, not a token bucket or sliding-window limiter. Traffic can burst around a bucket boundary: a client can consume its allowance at the end of one window and again at the start of the next. The effective short-period burst can therefore approach twice the configured per-window count.

The application passes `maxRequests` per route call. The Store accepts values up to 10,000 but that validation ceiling is not itself a production policy.

### 3.2 Current route limits

The inspected source passes the following limits. The Store default window is 60 seconds unless explicitly configured otherwise; the runtime construction shown does not override it.

| Route/action | Scope | Limit per window |
|---|---|---:|
| Pairing challenge creation | Account | 3 |
| Pairing challenge creation | Trusted client | 20 |
| Pairing redemption/enrollment | Trusted client | 10 |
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

The limits are per action and scope. They are not a single shared request budget for an account, credential, host, IP or the entire API.

### 3.3 Scope identity and privacy

- Account and credential scopes use stable account/credential identifiers.
- Client scope comes from the trusted-client-key resolver.
- Stored scope hashes avoid storing raw account IDs, credential IDs or IP-derived client keys in the rate-limit table.
- The hash uses a secret pepper, so the same scope does not produce a publicly reusable plain SHA-256 identifier.

This is pseudonymization, not anonymization. The pepper must remain secret and stable enough for the intended bucket continuity. Pepper rotation changes the scope hashes and effectively resets existing counters; it therefore needs an explicit operational plan.

### 3.4 Atomicity and multi-instance behavior

The unique primary key on `(scope_type, scope_hash, action, window_started_at)` and atomic upsert serialize increments for one bucket row. This avoids the classic read-count-then-write race for a single key.

It does not provide a global capacity limit. A large number of distinct client keys can still create many independent rows and consume database work/storage. A heavily targeted single account/client/credential can also create hot-row contention.

## 4. Current request path and important gaps

### 4.1 Agent route ordering

For authenticated Agent routes, the handler authenticates the bearer credential before applying the credential-scoped rate limit. Consequently:
- invalid/missing bearer attempts do not reach the credential-scoped limiter;
- repeated credential guesses can invoke the authentication Store lookup before a rate limit is applied;
- the reviewed Agent handler has no explicit account/client pre-authentication limiter for invalid credential attempts;
- a valid credential is limited only after successful authentication.

Enrollment is different: request shape is validated, then a trusted-client-scoped redemption limit is consumed before the pairing challenge lookup/transaction.

Pairing creation authenticates the owner and validates the request body before applying account/client limits. This protects the durable challenge creation operation, but it does not prevent all work associated with unauthenticated requests, body parsing or session authentication.

### 4.2 Owner route ordering

Owner routes authenticate the session before applying limits to command creation, credential revocation and credential rotation. Therefore unauthenticated session probing and failed session authentication are not covered by these Community Agent action buckets.

The account/client limits are applied to the mutating operation paths. Read-only list/detail routes have a bounded list limit (maximum 100 rows) but no explicit Community Agent-specific rate-limit call was found in the reviewed owner handler.

### 4.3 Request parsing occurs before some limits

The Node adapter reads and buffers the incoming request body before dispatching the handler. The adapter enforces a body-size cap, but route-level rate limiting cannot protect that upstream body-read work. Edge admission, connection controls and request timeouts must therefore protect the server before handler logic runs.

The Agent handler also validates JSON before the enrollment rate-limit call. Malformed enrollment traffic can consume HTTP parsing/validation resources without incrementing the pairing-redemption bucket.

### 4.4 HTTP 429 behavior

Rate-limited routes return HTTP 429 with a generic `RATE_LIMITED` error. The inspected route code does not add a `Retry-After` header or return a reset timestamp. Clients therefore need documented bounded backoff rather than relying on a server-provided retry schedule.

A rate-limit response should not reveal account existence, credential validity or internal bucket identity.

## 5. Request and connection resource limits

### 5.1 Current controls

The reviewed source establishes:
- Community Agent and owner handler JSON body maximum: 16 KiB;
- Node adapter body maximum: 16 KiB;
- Node server `headersTimeout`: 15 seconds;
- `requestTimeout`: 30 seconds;
- `keepAliveTimeout`: 5 seconds;
- `maxHeadersCount`: 100;
- PostgreSQL pool maximum: environment-configurable, default 10 and validated range 1–100;
- PostgreSQL connection acquisition timeout: 5 seconds;
- PostgreSQL idle connection timeout: 30 seconds.

The Node adapter rejects an oversized declared Content-Length and also counts streamed bytes, so a request without a useful Content-Length cannot bypass the application body-size cap.

### 5.2 Limits not established

The inspected source does not establish:
- a global maximum number of simultaneous inbound connections or requests;
- per-IP, per-account or per-route concurrency semaphores;
- a bounded application work queue;
- a global request-rate budget before authentication;
- a reverse-proxy/WAF connection, request and bandwidth policy;
- an explicit maximum response size for every route;
- a tested slow-client/slowloris policy at the real ingress;
- a CPU/memory budget or process-level overload shedding strategy;
- PostgreSQL statement timeout, lock timeout or transaction timeout for this Agent Store;
- a database pool queue-length cap or explicit overload response before requests accumulate waiting for a connection.

Node HTTP timeouts and a bounded pool are useful, but they are not equivalent to bounded total work under concurrent load.

### 5.3 Pool saturation path

The runtime uses one PostgreSQL pool for the wider API, not only Community Agent operations. Community Agent rate-limit increments, authentication, heartbeats, polls, command transitions and owner operations therefore share database capacity with other API subsystems.

A burst of Agent traffic can compete with player auth, matchmaking and other backend paths. The default pool size is 10, configurable up to 100; raising it is not automatically a fix because the database has a finite connection and CPU budget.

No measured capacity or production pool sizing can be inferred from these settings.

## 6. PostgreSQL rate-limit table lifecycle

Migration 056 creates `community_agent_rate_limit_buckets` with:
- scope type, 64-character scope hash, action, window start and positive request count;
- a composite primary key across scope type/hash/action/window;
- an index on `window_started_at`.

Migrations 067 and 068 expand the action constraint for owner commands and credential lifecycle actions.

The reviewed Store increments or inserts buckets but no cleanup worker, partitioning policy, TTL, scheduled deletion or bounded-retention mechanism was found in the inspected Community Agent persistence/maintenance paths. Audit 090 also records that rate-limit bucket retention/cleanup was not verified.

This creates a storage-growth risk: each distinct scope/action/window combination can leave a persistent row. Distributed clients can generate many client-scope hashes. Even when request counts stop changing, historical buckets remain unless an external/unreviewed maintenance mechanism exists.

Do not delete rows blindly:
- active-window rows must remain for correct enforcement;
- cleanup must use a safe age cutoff and bounded batches;
- any retention policy must account for incident investigation needs;
- deletion must not interfere with concurrent upserts or create a reset bypass at a boundary;
- verify index and vacuum behavior under representative cardinality.

No claim is made that the table is currently large; no database was queried.

## 7. Abuse scenarios and attack paths

### ABUSE-099-01 — Invalid Agent credential flood
Attacker sends many invalid bearer credentials. Authentication Store work occurs before credential-scoped limits. A high request volume can consume HTTP and PostgreSQL capacity.

**Required controls:** edge/global/client pre-auth rate limit; bounded authentication query cost; generic failure response; short abuse windows; source-level and account-independent throttles; monitor failed-auth rate.

### ABUSE-099-02 — Distributed enrollment guessing
Multiple sources attempt pairing-code redemption. Current client-scoped limit is useful only to the extent client identity is trustworthy and attackers cannot distribute across many sources. Invalid requests are validated before the limiter; the pairing code itself has high entropy, but the redemption endpoint still needs global admission and abuse monitoring.

**Required controls:** global and per-client pre-auth budgets, bounded DB work, alerting on aggregate failure patterns, no response distinction that leaks code validity beyond the documented generic error.

### ABUSE-099-03 — Authenticated Agent heartbeat/poll flood
A valid credential can send up to the configured fixed-window limit for each action. Four independent route budgets mean a single credential can consume several times the nominal heartbeat budget across different operations. Fixed-window boundary bursts are possible.

**Required controls:** per-credential and per-installation budgets in V2, global route caps, heartbeat cadence enforcement, concurrency limits and adaptive overload handling. Do not set a lower poll limit without checking the Agent's retry/poll protocol.

### ABUSE-099-04 — Account/client scope spraying
Attackers can distribute requests across many client keys or accounts. Per-scope limits alone do not cap aggregate work.

**Required controls:** global API and route budgets, edge controls, account-wide aggregate policies, trusted source identity and alerting.

### ABUSE-099-05 — Rate-limit table cardinality growth
Many distinct client keys create new persistent bucket rows across actions and time windows.

**Required controls:** bounded retention, scheduled cleanup, cardinality monitoring, safe partitioning/archival only if justified by measured scale.

### ABUSE-099-06 — Hot bucket contention
A popular account, credential or client creates concurrent upserts on one primary-key row.

**Required controls:** load-test contention, keep the limiter query short, bound request concurrency, consider a dedicated rate-limit service only after measured evidence and a failure-mode design. Do not introduce Redis merely as an unmeasured optimization.

### ABUSE-099-07 — PostgreSQL pool exhaustion
A burst across Agent, owner and other API routes occupies the shared pool. Requests queue for connections and latency cascades.

**Required controls:** global admission, concurrency budgets, query/lock timeouts, pool wait metrics, overload shedding, per-subsystem capacity planning and load tests.

### ABUSE-099-08 — Slow body / connection exhaustion
An attacker opens many connections and sends bodies slowly. Body-size limits do not by themselves bound the number of concurrent slow readers.

**Required controls:** edge connection limits, slow-client timeouts, maximum concurrent requests, bounded buffering, early rejection and network-level DDoS controls.

### ABUSE-099-09 — Owner command amplification
A valid owner account sends commands across many child servers. Per-account limit exists, but no separate per-child limit or global command-queue cap was established by this review.

**Required controls:** account + installation + child limits, queue depth cap, duplicate/idempotent command behavior, command TTL and queue-age alerts. Preserve child-scoped authorization.

### ABUSE-099-10 — Read-only owner enumeration
List/detail routes are authenticated and list pagination is capped at 100, but a high request rate can still consume session and DB resources.

**Required controls:** read-route rate limits, global/session budgets, bounded DB query time, cache only where safe and never across owners.

### ABUSE-099-11 — Failure amplification
If PostgreSQL or the limiter query is unavailable, the route catches errors and generally returns a 503. This is safer than silently allowing unlimited requests, but the database dependency can make the limiter unavailable at the same time the main operation is unavailable.

**Required controls:** fail-closed policy for security-sensitive writes, bounded retries, circuit breaker/overload shedding where appropriate, clear readiness state and no retry storm.

### ABUSE-099-12 — Denial-event flood
Persisting one security event for every invalid request could itself become a database DoS vector. Audit 090 calls for bounded security-event recording.

**Required controls:** aggregate counters, sampled events, bounded cardinality, per-source suppression and durable summary windows rather than one unbounded row per packet/request.

## 8. Required rate-limit architecture

### 8.1 Layered admission

The target should use independent layers with clear responsibilities:

1. **Network/edge layer:** volumetric DDoS mitigation, connection and bandwidth caps, request/header limits, bot controls where justified.
2. **Global API admission:** bounded total in-flight requests and global route budgets before expensive authentication/database work.
3. **Pre-authentication abuse controls:** trusted-client and global budgets for invalid bearer, session, pairing and enrollment attempts.
4. **Authenticated principal limits:** account, session, installation, child server and credential budgets.
5. **Operation-specific controls:** pairing creation/redemption, credential rotation/revocation, command creation, heartbeat, poll, ACK and result.
6. **Database resource controls:** pool bounds, query/lock timeouts, statement budgets, bounded queues and overload behavior.

A limit at one layer must not be assumed to protect earlier layers.

### 8.2 Fixed-window policy

If fixed windows remain:
- document boundary burst semantics;
- use PostgreSQL time as the authority;
- test concurrent increments and exact threshold behavior;
- include explicit reset information or Retry-After where safe;
- keep limits configurable by action/scope with strict validated bounds;
- add global budgets so per-scope distribution cannot evade total capacity.

A token bucket or sliding-window algorithm may reduce boundary bursts, but algorithm replacement must be justified by measured traffic and designed for atomic multi-replica behavior. Do not change algorithms without a migration/compatibility plan.

### 8.3 V2 installation and child scopes

When the approved parent Installation + N child-server model is implemented:
- installation-level limits must cap aggregate work across all child servers on one VPS;
- child-level limits must prevent one child from monopolizing its Agent;
- owner/account limits must cap total command and credential operations;
- credentials must remain scoped to their intended installation/child authorization contract;
- client IP remains a supplementary abuse signal, never an authorization identity;
- installation-level throttling must not permit one child to reset or bypass sibling budgets.

Do not retrofit installation scope into V1 credentials. V1 remains child-scoped until a separately reviewed V2 protocol is implemented.

## 9. Fail-closed and retry behavior

Current Store errors in rate-limit calls are caught by the route-level handler and generally become service-unavailable responses. Do not convert database/rate-limiter failure into "allowed".

Required behavior:
- limiter unavailable: reject security-sensitive operation with bounded 503/overload response;
- no unbounded immediate retries by clients;
- include bounded exponential backoff and jitter in Agent retry policy;
- honor Retry-After if added;
- keep enrollment and owner mutations idempotent across lost responses;
- retries of a logical command must retain the same idempotency key and immutable request fingerprint;
- do not charge a logical operation multiple times in a way that permanently locks out a legitimate client after an uncertain response without documenting that policy;
- distinguish request admission from operation commit: a rate-limit allowance does not mean the operation committed;
- return generic rate-limit errors without exposing bucket hashes, account existence or credential validity.

For heartbeat/poll, the Agent must follow a documented schedule and jitter policy so synchronized clients do not create periodic thundering herds. The current heartbeat response advertises a 15-second next-heartbeat interval and immediate command polling; the actual Agent scheduler and fleet jitter behavior were not verified in this audit.

## 10. Observability and operations

Audit 090 found no complete durable security-event stream for failed authentication, pairing failures, rate-limit denials and many authorization failures, and no established DB pool saturation metrics/alerts in the reviewed source.

Required bounded metrics:
- request count and 429/401/403/5xx by route/action and environment;
- invalid bearer and pairing failure counts, aggregated and sampled;
- limiter query latency/error and DB pool wait/acquire timeout;
- rate-limit bucket row count/cardinality and oldest retained window;
- active connections, in-flight requests and rejected overload requests;
- p50/p95/p99 request and DB latency;
- command queue depth and oldest queued age;
- Agent heartbeat freshness and poll cadence;
- CPU, memory and event-loop delay on API processes.

Metric labels must not contain raw account IDs, credential IDs, IP addresses, pairing codes, tokens, command IDs or arbitrary request paths.

Alerts must be based on measured baseline and load testing, not invented static thresholds. Rate-limit denials and invalid-auth spikes should be aggregated to avoid turning the logging path into a secondary denial-of-service vector.

## 11. Required tests and load programme

### 11.1 Unit and route tests
- Each action returns allowed for requests 1..N and denied at N+1.
- Exact fixed-window boundary behavior is documented and tested.
- Invalid/missing bearer requests hit pre-auth abuse limits once implemented.
- Malformed enrollment requests cannot bypass global admission.
- Owner read-only routes have explicit bounded budgets.
- 429 responses have documented client retry behavior and do not leak principal existence.
- Limiter DB failure returns fail-closed response.
- Duplicate/retried logical operations preserve idempotency semantics.
- Account, client, credential, installation and child scopes cannot be confused or substituted.

### 11.2 PostgreSQL concurrency tests
- Many concurrent calls to one scope/action/window never allow more than the configured count.
- Many API instances sharing PostgreSQL observe one common counter.
- Distinct-scope floods remain bounded by global admission.
- Hot-key contention latency and lock waits are measured.
- Cleanup racing with active bucket upserts cannot reset a live window.
- Cleanup is bounded, resumable and safe under repeated execution.
- Pepper rotation behavior is documented and tested.
- Pool saturation produces bounded failure rather than unbounded waiting.

### 11.3 HTTP and resource tests
- Slow headers and slow request bodies are terminated by the configured edge/server policy.
- Large body is rejected before unbounded buffering.
- Header count/size and request-target limits are enforced.
- Large numbers of idle keep-alive and active requests cannot exhaust the process.
- Concurrent requests cannot create an unbounded in-memory queue.
- Authentication failures do not cause excessive DB query amplification.
- Error handling remains bounded when PostgreSQL is slow or unavailable.

### 11.4 Load and resilience tests

Run against an isolated PostgreSQL 19 test environment and representative API build:
- baseline single-client and multi-client throughput;
- authenticated Agent heartbeat/poll mix;
- invalid bearer and invalid pairing traffic;
- owner command and read-only query mix;
- high-cardinality client-scope traffic;
- hot account/credential bucket contention;
- DB pool saturation and slow-query injection;
- PostgreSQL restart/failover and network partition;
- API process restart during active requests;
- recovery after rate-limit store outage;
- multi-replica load with shared database.

Record actual throughput, p50/p95/p99 latency, 429/503 rate, pool wait, DB CPU/IO, lock waits, row growth, memory and event-loop delay. Do not publish capacity claims until repeatable results exist.

## 12. Prioritized risk register

Severity is a qualitative engineering priority, not a CVSS score and not a claim that exploitation has occurred.

| ID | Severity | Risk | Required treatment |
|---|---|---|---|
| DOS-099-01 | Critical | Invalid Agent bearer attempts authenticate before credential-scoped rate limit | Add global and trusted-client pre-auth throttles |
| DOS-099-02 | Critical | Per-scope buckets do not cap distributed aggregate traffic | Edge DDoS controls and global admission/concurrency budgets |
| DOS-099-03 | High | Shared PostgreSQL pool can be saturated by API/Agent traffic | Measure pool behavior, bound concurrency and add overload shedding |
| DOS-099-04 | High | Rate-limit buckets have no verified cleanup/retention worker | Design bounded cleanup and cardinality monitoring |
| DOS-099-05 | High | No explicit read-only owner route rate limit found | Add session/account/client budgets |
| DOS-099-06 | High | Request body is buffered before route-level limiter | Protect earlier path with edge/global admission and connection limits |
| DOS-099-07 | High | No established global in-flight request cap | Add bounded concurrency and queue policy |
| DOS-099-08 | High | Fixed-window boundary bursts can nearly double short-period allowance | Document or adopt measured atomic token/sliding-window policy |
| DOS-099-09 | High | No verified per-installation aggregate budget for future multi-child Agent | Add installation + child hierarchy in V2 |
| DOS-099-10 | Medium | 429 responses do not expose Retry-After/reset guidance in inspected route code | Define client backoff and safe retry metadata |
| DOS-099-11 | Medium | Invalid pairing/malformed requests may consume parse/validation resources before limit | Global pre-auth admission and bounded validation path |
| DOS-099-12 | Medium | No rate-limit denial event stream and pool saturation alerts evidenced | Bounded metrics, sampled events and operational alerts |
| DOS-099-13 | Medium | Client-scope cardinality can grow with distributed source identities | Global caps, retention and cardinality safeguards |
| DOS-099-14 | Medium | No measured Agent fleet jitter/thundering-herd behavior | Define and test jittered schedules |

## 13. Implementation sequence

1. **Pre-authentication protection:** add global and trusted-client budgets before credential/session/pairing lookups; do not rely on credential scope for invalid tokens.
2. **Global admission:** cap in-flight requests and expensive DB-bound work; define bounded overload responses.
3. **Read-only route protection:** add explicit limits for owner list/detail and other resource-intensive reads.
4. **Rate-limit lifecycle:** design safe retention/cleanup, cardinality monitoring and pepper rotation policy.
5. **DB resilience:** measure pool wait/lock/query behavior, add appropriate timeouts and prevent one API subsystem from monopolizing all DB capacity.
6. **Retry contract:** define 429 Retry-After/backoff/jitter and preserve idempotency for logical operations.
7. **Observability:** add bounded metrics and sampled/aggregated security events.
8. **V2 hierarchical limits:** installation + child + owner budgets without widening V1 credentials.
9. **Load programme:** run PostgreSQL 19 concurrency, multi-replica, saturation and failure-injection tests before capacity claims.

Do not change production limits, pool sizes, migrations, Redis topology, proxy/WAF configuration or VPS settings based solely on this audit. Each change requires measured workload evidence and explicit approval.

## 14. External standards and references

- RFC 6585, Section 4 — 429 Too Many Requests: https://www.rfc-editor.org/rfc/rfc6585.html#section-4
- RFC 9110 — HTTP Semantics: https://www.rfc-editor.org/rfc/rfc9110.html
- PostgreSQL documentation — INSERT / ON CONFLICT: https://www.postgresql.org/docs/current/sql-insert.html
- PostgreSQL documentation — date_bin: https://www.postgresql.org/docs/current/functions-datetime.html
- OWASP API Security Top 10 — Unrestricted Resource Consumption: https://owasp.org/API-Security/editions/2023/en/0xa4-unrestricted-resource-consumption/

Standards and documentation describe protocol/database behavior; they do not prove this deployment conforms or has sufficient capacity.

## 15. Verification limits and non-claims

- Confirmed the 099 target file did not exist on the reviewed branch before creation.
- Reviewed current route handlers, PostgreSQL rate-limit implementation, migration constraints, Node HTTP adapter/server limits, PostgreSQL pool configuration, relevant tests and prior audits.
- Current configured rate-limit window is 60 seconds by default; the Store permits 10–3600 seconds.
- Current route limits in Section 3.2 are source-level arguments, not measured traffic capacity.
- No production database was queried; no bucket row counts, lock waits, table sizes or pool saturation measurements are known.
- No live edge/WAF/proxy/DDoS configuration was inspected.
- No code, SQL, migration, CI configuration, Redis setup, deployment, proxy, firewall or VPS setting was changed.
- No tests, typecheck, build, CI, benchmark, load test, fuzz test or failure-injection test was run.
- No production capacity or security sign-off is implied.

## Final decision

The Community Agent Backend already has PostgreSQL-backed fixed-window counters and meaningful account/client/credential limits. It also bounds JSON bodies, Node HTTP timeouts/header count and PostgreSQL pool size. These controls are not sufficient as a complete DoS-resilience design.

The highest-priority gap is that invalid Agent credentials are authenticated before the credential-scoped limiter, so that limiter does not protect the authentication lookup itself. Per-scope counters also cannot stop distributed aggregate traffic, and no rate-limit bucket cleanup or global in-flight request cap was established in the reviewed source.

Before public production exposure, add pre-authentication and global admission controls, protect the shared PostgreSQL pool, define bucket retention and test under concurrent multi-replica load. For V2, add installation-level aggregate budgets while preserving child-scoped command authorization and the V1 credential boundary.
