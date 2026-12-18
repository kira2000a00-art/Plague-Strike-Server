# Community Agent Observability, Security Logging, Metrics & Incident Response Audit

**Audit:** 090  
**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Branch:** `fix/community-agent-owner-api`  
**Scope:** source-level review of Community Agent HTTP handling, PostgreSQL persistence, schema migrations, API application routing, process startup/systemd configuration, and current tests.  
**Status:** design/source audit only. No runtime instrumentation or incident-response exercise was performed.

## Executive assessment

The current implementation has useful operational state and a limited append-only server audit trail, but it does **not yet provide a complete security-observability or incident-response capability**.

Positive controls:
- Pairing codes and Agent credentials are persisted as SHA-256 digests, not plaintext.
- The enrollment HTTP response does not return the Agent credential.
- Owner command and credential lifecycle changes write database audit events.
- Heartbeat state, process-generation history, command transitions, and rate-limit buckets provide some operational evidence.
- The API service sends stdout/stderr to systemd journal, and the service runs with a restrictive systemd sandbox.

Material gaps:
- No structured request/security event logger or request/correlation ID propagation was found in the inspected Community Agent path.
- Invalid credentials, rejected pairing attempts, rate-limit denials, origin failures, and many authorization failures are returned as HTTP responses but are not persisted as security events by the inspected handler/store.
- The existing `community_server_audit_events` table is a server-operation audit trail, not a complete authentication/security event ledger.
- No Community Agent-specific metrics endpoint/exporter, alert rules, dashboard definitions, or incident runbook were found in the reviewed source/configuration.
- The current systemd journal destination is present, but retention, forwarding, access controls, and alerting are host/deployment concerns not established by this repository review.
- The code does not establish that upstream reverse-proxy access logs redact Authorization headers, query strings, request bodies, or pairing codes.

**Conclusion:** the system can reconstruct some successful owner actions and command lifecycle changes, and it can inspect current heartbeat/process state. It cannot reliably detect and investigate all authentication abuse, failed enrollment attempts, credential probing, or API-wide incidents from its own durable records.

## 1. Evidence reviewed

- `src/community-agent-http-handler.ts`
- `src/postgres-community-agent-store.ts`
- `src/api-http-application.ts`
- `src/server.ts`
- `src/community-agent-http-handler.test.ts`
- `src/postgres-community-agent-owner.test.ts`
- `migrations/055_community_agent_control_plane.sql`
- `migrations/056_community_agent_fencing_and_rate_limits.sql`
- `migrations/068_community_agent_credential_lifecycle.sql`
- `migrations/069_community_agent_enrollment_recovery.sql`
- `ops/systemd/psz-api.service`
- `package.json`
- Existing audits 073–089 as design context; no claims from those documents were treated as new runtime evidence.

The audit did not inspect live host journal contents, reverse-proxy configuration, external log aggregation, production database contents, cloud monitoring, or an operational alerting account. Their configuration and behavior remain unverified.

## 2. Existing observability and audit evidence

### 2.1 PostgreSQL operational state

Migration 055 creates:
- `community_servers` with `last_seen_at`, Agent version, protocol version, process generation, heartbeat sequence, process state, build/map/mode/player count and CPU/memory/disk telemetry.
- `community_agent_credentials.last_used_at`.
- `community_server_commands` with command status and lifecycle timestamps.
- `community_server_audit_events`, indexed by server and occurrence time.

Migration 056 adds process-generation history and rate-limit buckets. The generation table stores first/last seen, last sequence and retirement time. Rate-limit buckets retain hashed scope identifiers, action, window and request count.

Migration 068 expands the rate-limit action set and adds credential-rotation idempotency records. Migration 069 adds immutable enrollment-recovery bindings.

These are useful persisted operational facts. They do not, by themselves, form a complete security event stream.

### 2.2 Existing append-only audit trail

The current `community_server_audit_events` records successful or committed server-scoped events such as:
- `agent.enrolled`;
- owner command creation and credential lifecycle actions (as implemented by the owner API/store);
- `command.acknowledged`;
- `command.result`.

Migration 068 installs a trigger rejecting UPDATE, DELETE and TRUNCATE on this table.

Limitations:
- Events are tied to a `community_server_id`; failed authentication may have no trusted server identity and is not represented.
- The schema has no request ID, source network/client fingerprint, installation ID, credential ID, process generation, event severity, structured reason metadata, or correlation/trace ID columns.
- It does not record every HTTP outcome or rate-limit rejection.
- It is not a general incident/security ledger and should not be overloaded with every heartbeat.

The append-only trigger is useful defense in depth, but does not prove protection from privileged database operators, superusers, backups being altered, or log-store compromise.

### 2.3 Application and host logs

The inspected Community Agent handler returns stable error codes and catches unexpected errors into a generic 503 response. It does not emit structured request/security events in the reviewed code.

The API process currently writes startup, shutdown, and fatal startup messages to stdout/stderr. The systemd unit directs both streams to journald with `SyslogIdentifier=psz-api`.

No repository evidence was found for:
- JSON structured application logging;
- request ID generation/propagation;
- per-route latency/error logging;
- explicit secret-redaction middleware;
- log forwarding or a configured retention policy;
- Community Agent alert rules or dashboards.

This does not prove the deployed host has no external logging. It means such coverage cannot be confirmed from the reviewed repository.

## 3. Secret-handling and log-leakage review

### Positive source-level controls
- Pairing code format and Agent token format are validated before use.
- Enrollment hashes the pairing code and Agent credential before passing them to the Store.
- The database schema stores fixed-length 32-byte digests for pairing codes and Agent credentials.
- The enrollment response returns server ID, credential ID and protocol version, but not the raw Agent credential.
- JSON API responses use `Cache-Control: no-store` and `Pragma: no-cache` in the Community Agent handler.
- The reviewed handler does not intentionally log request bodies or Authorization headers because it contains no request logger.

### Unresolved leakage surfaces
- The Authorization header is a bearer secret. The repository review cannot establish whether the reverse proxy, load balancer, APM agent, hosting platform, or debug middleware records it.
- Pairing codes are returned once in the pairing-create response. Request/response body capture or proxy tracing could expose them.
- Enrollment request bodies contain both pairing code and client-generated Agent credential. Body logging must be disabled or field-redacted before any observability agent is enabled.
- URL query strings, if ever added to routes, must not carry secrets. Current routes use path IDs and JSON bodies; no query-secret contract was found.
- Unexpected exception strings are written by `src/server.ts` on startup failure. The reviewed Community Agent handler suppresses internal exception details from its HTTP response, but no centralized redaction policy was found for logs generated by other layers.
- `safeMessage` is caller-supplied operational text with length/control-character validation. It must be treated as untrusted data and must never be copied into general logs without escaping, size limits and a data-classification policy.

**Required policy:** never log raw Authorization values, pairing codes, Agent credentials, session cookies, CSRF tokens, private keys, database URLs/passwords, request bodies, or full credential-bearing headers. Log stable identifiers and outcomes instead. Hashes/digests of secrets should generally not be emitted either; use opaque IDs.

## 4. Detection coverage and blind spots

| Signal / event | Persisted or emitted today | Assessment |
|---|---|---|
| Successful Agent enrollment | Server audit event + enrollment row | Partial evidence |
| Failed/invalid pairing redemption | HTTP response only in inspected path | No durable security event |
| Invalid/revoked Agent credential | HTTP 401 only in inspected path | No durable security event |
| Rate-limit denial | HTTP 429; bucket records usage state | Denial event not explicitly recorded |
| Heartbeat accepted | Server and generation state | Operational state, not event history |
| Stale heartbeat generation/sequence | HTTP 409; limited current state | No explicit security event |
| Owner command create | Server audit event | Positive coverage |
| Command ACK/result | Server audit event | Positive transition coverage |
| Credential rotate/revoke | Server audit event | Positive coverage |
| Unexpected handler failure | Generic 503 response | No structured error event in handler |
| API latency / route saturation | Not found in reviewed code | Unverified / absent in source |
| DB pool saturation / query latency | Not found in reviewed code | Unverified / absent in source |
| Multi-instance correlation | No request/trace ID contract found | Gap |
| Host/service restart | systemd journal messages | Host-local evidence; alerting/retention unverified |

The rate-limit bucket table is useful for forensic analysis of aggregate counts by hashed scope/action/window, but it is not a substitute for a denial event stream. Its retention/cleanup and operator query workflow were not verified in this audit.

## 5. Required observability design

Implement a small, provider-neutral observability layer before selecting a paid monitoring vendor.

### 5.1 Structured event envelope

Each application event should use a stable schema:
- `timestamp` in UTC;
- `level` and versioned `event_name`;
- `service`, deployment/environment and instance identifier;
- `request_id` generated at trusted ingress or generated by API and returned in a response header;
- optional `trace_id` / `span_id` when tracing is enabled;
- route template and HTTP method (never raw query string);
- status code, duration, outcome/reason code;
- trusted account/server/installation/credential identifiers where available;
- trusted client-key hash or coarse network metadata only where privacy policy permits;
- process generation and command ID for lifecycle events;
- no raw request/response body and no secret-bearing header values.

Do not trust caller-supplied request IDs as globally authoritative. Validate format/length, preserve a separately generated internal ID, and record the upstream ID only as a distinct field when a trusted proxy supplies it.

### 5.2 Security event taxonomy

At minimum, emit events for:
- pairing challenge created, expired, revoked and redeemed;
- invalid/expired/replayed pairing attempt;
- Agent credential authentication success/failure and revoked-credential use;
- rate-limit threshold and denial, grouped to avoid event floods;
- owner authorization failure and cross-owner resource denial;
- credential rotation/revocation and server revocation;
- stale process generation/sequence;
- invalid command transition and repeated command submission;
- database unavailable, transaction failure/deadlock and pool exhaustion;
- unexpected 5xx and service startup/shutdown/restart.

For failures where identity is unknown, record a bounded, privacy-reviewed client scope and request ID; do not fabricate an account/server identity.

### 5.3 Metrics

Use bounded-cardinality metrics. Never label metrics with raw account IDs, server IDs, credential IDs, IP addresses, tokens, pairing codes, command IDs, arbitrary error messages, or raw URL paths.

Recommended metrics:
- request count and latency histogram by route template, method, status class and outcome;
- Agent authentication failures by coarse reason;
- pairing redemption failures and rate-limit denials by action;
- active/online/stale Community Agent counts;
- heartbeat age histogram and stale-generation/sequence counts;
- queued/delivered/accepted/running/expired command counts and oldest queued age;
- command transition failures and execution-unknown count;
- PostgreSQL pool wait time, active/idle connections, query latency and transaction failures;
- process restarts, event-loop delay, memory and CPU;
- log delivery failures / dropped events.

Metric labels must be fixed enumerations. High-cardinality identifiers belong in access-controlled logs/traces, not metric labels.

### 5.4 Alert rules

Define thresholds from measured baseline and load tests, not invented static limits. Minimum alert families:
- sustained spike in invalid Agent authentication or pairing failures;
- rate-limit denials above baseline;
- repeated revoked-credential use;
- Agent fleet heartbeat degradation / sudden offline population;
- command queue age or nonterminal command accumulation;
- elevated 5xx, database errors, pool saturation and p95/p99 latency;
- API process restart loop or missing heartbeat of the API service;
- logging pipeline unavailable or event loss.

Alerts must include service/environment, time window, route/action, correlation identifiers where safe, and a runbook link. Avoid including secrets or raw payloads.

## 6. Incident response requirements

Create a version-controlled runbook with these procedures:

1. **Credential compromise:** identify credential/server, revoke credential, verify old token rejection, rotate/re-pair through owner-authorized flow, review commands around the compromise window.
2. **Pairing abuse:** rate-limit and temporarily restrict affected scope, inspect challenge lifecycle and redemption outcomes, revoke affected server/credential, preserve evidence.
3. **Suspicious command execution:** freeze further owner command issuance if necessary, inspect append-only command audit, command lifecycle, Agent process generation and owner identity; distinguish control-plane status from actual host process state.
4. **Agent outage:** compare last heartbeat, process generation, command queue age, API/DB health and host journal. Do not assume an expired command means the host process was stopped.
5. **Database or logging incident:** preserve database snapshots and host logs, document time range and integrity metadata, verify backup access, and record gaps in evidence.
6. **Post-incident:** timeline, scope, affected identities/resources, containment, recovery, root cause, evidence references, corrective actions and owner.

Operational prerequisites:
- synchronized UTC clocks (NTP) across API hosts, PostgreSQL and Agent hosts;
- documented retention periods and legal/privacy basis;
- least-privilege log/metrics access and audited operator access;
- encrypted transport and storage for remote log forwarding;
- tested backup/export of security events;
- an explicit policy for incident evidence preservation and deletion;
- periodic tabletop exercise and credential-revocation drill.

## 7. Implementation sequence

1. Add request ID propagation and a structured logger with a deny-by-default redaction policy. Add tests proving that Authorization, pairing code, Agent credential, cookies and request bodies never appear in emitted records.
2. Add security-event recording for authentication failures, pairing failures, rate-limit denials and authorization denials. Use a separate bounded security-event model; do not overload heartbeat rows or the command audit table.
3. Extend successful lifecycle audit events with request/correlation metadata and the relevant installation/credential/process-generation identifiers once the installation topology is implemented.
4. Add metrics with fixed label sets and health/readiness diagnostics that do not disclose secrets.
5. Add dashboards, alert rules, retention/forwarding configuration and the incident runbook.
6. Add integration tests for event atomicity, redaction, log failure behavior, event flooding, multi-instance correlation and alert signal generation.
7. Run a controlled incident-response exercise before production enablement.

### Database design guardrails

- Reconcile migration history before authoring/applying any new migration (audits 072/083).
- Do not change the existing append-only guarantees casually.
- Avoid storing full IP addresses or arbitrary request metadata by default; define retention and privacy constraints first.
- Security-event writes should not make authentication/command processing fail open. Decide explicitly which events require transactional durability and which may use a durable outbox.
- If using an outbox, commit security-critical event intent in the same transaction as the state change, then deliver asynchronously with idempotency and observable retry/dead-letter handling.
- Ensure database roles can INSERT required events but cannot UPDATE/DELETE them; verify runtime grants and privileged bypass assumptions (audit 084).

## 8. Test matrix required before production

- Assert no secret appears in structured logs for success, 4xx, 5xx, thrown exceptions and proxy-originated failures.
- Assert every request gets a unique internal request ID and IDs survive asynchronous DB/service boundaries.
- Assert failed authentication, invalid pairing, rate-limit denial and owner authorization failure generate bounded security events.
- Assert event writes are atomic with state transitions where required.
- Assert log exporter outage does not leak data, exhaust memory, block request handling indefinitely, or silently discard security-critical records.
- Assert metrics labels remain bounded under random IDs and malformed paths.
- Assert rate-limit floods do not create unbounded event volume.
- Assert multi-instance requests can be correlated without trusting spoofed headers.
- Assert UTC timestamps and retention/cleanup behavior.
- Perform a tabletop exercise for leaked Agent token, leaked pairing code, compromised API host, database outage and log pipeline outage.

## 9. Findings and severity

| ID | Severity | Finding |
|---|---|---|
| OBS-090-01 | High | No structured request/security event logging or request correlation was found in the inspected Community Agent path. |
| OBS-090-02 | High | Failed authentication, pairing attempts and rate-limit denials are not represented in a durable security event stream by the inspected code. |
| OBS-090-03 | High | Secret-redaction behavior at reverse proxy/APM/logging boundaries is unverified; bearer and pairing secrets could be exposed outside the handler. |
| OBS-090-04 | Medium | Existing append-only audit table covers selected successful server/command lifecycle events, not complete security activity. |
| OBS-090-05 | Medium | No Community Agent metrics, dashboards, alert rules or incident runbook were found in reviewed repository files. |
| OBS-090-06 | Medium | Host journal output exists, but retention, remote forwarding, access controls and alerting are not established by repository evidence. |
| OBS-090-07 | Medium | Caller-provided `safeMessage` is persisted as bounded text; downstream log/console rendering must escape it and must not treat it as trusted diagnostic text. |
| OBS-090-08 | Low | Existing rate-limit buckets provide aggregate forensic counts but no explicit event for a denied request; retention/query operations are not documented here. |

## 10. Scope and verification limits

- Source/configuration review only.
- No code or SQL migration was changed.
- No database was queried or modified.
- No tests, typecheck, build, CI, deployment, live host, or VPS checks were run.
- No reverse-proxy, APM, journald retention, external log aggregation, or monitoring configuration was available in the reviewed repository scope.
- Findings describe what was present in the inspected branch and files; external infrastructure may add controls, but those controls remain unverified.

## Final decision

**Not production-observability-ready.** Existing database state and append-only command/owner audit records are a useful foundation, but the Backend still needs a redacted structured logging contract, durable security-event coverage, bounded metrics, alerting, and an exercised incident-response runbook before operators can reliably detect and investigate Community Agent security incidents.
