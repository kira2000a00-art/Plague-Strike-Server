# Community Agent Security Threat Model & Attack Surface Analysis

**Audit:** 097  
**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Branch:** `fix/community-agent-owner-api`  
**Status:** source-backed threat-model audit; implementation and residual-risk assessment.  
**Scope:** Community Agent control plane, owner API, pairing/enrollment, credentials, command delivery, PostgreSQL persistence, host/VPS boundary, recovery, deployment and operational security.  
**No implementation claim:** no runtime code, SQL migration, tests, database, CI configuration, deployment or VPS state was changed or exercised.

## 1. Executive summary

The reviewed branch contains a v1 Community Agent control plane based on one community server per enrollment and a server-scoped bearer credential. It has useful controls: pairing codes and credentials are stored as digests; pairing challenges are single-use and expiry-checked in the redemption transaction; owner operations derive account identity from the authenticated session; cookie-authenticated mutations require CSRF validation; request bodies use exact-key validation; routes use rate limits; command/process state is persisted; credential changes serialize on the child server row; and audit records are append-only.

These controls do not amount to a complete security boundary for the approved target architecture. The reviewed branch does not implement the parent installation identity, multi-child attachment model, DPoP proof-of-possession, installation-level disable/revocation, v2 recovery or host replacement. It must not be described as if those protections already exist.

**Overall assessment: HIGH residual architectural risk for production use.** The most important blockers are:
1. bearer-token theft is sufficient to impersonate a v1 Agent until the credential is revoked;
2. the current schema cannot express a single Agent installation managing multiple child servers with parent-level authorization;
3. no v2 DPoP/replay-verification path is implemented in the reviewed handler;
4. trusted-proxy/client identity, production DB role separation and deployment secret handling are not established by this source review;
5. the host/process boundary is not equivalent to Backend authorization—credential revocation cannot stop a process already running on a VPS;
6. backup restore and host compromise require fail-closed reconciliation that is not demonstrated as an operationally tested workflow.

This is a threat model and prioritized engineering plan, not a penetration test, cryptographic certification or production security sign-off.

## 2. System, assets and security objectives

### 2.1 System under review

Current v1 path:
- Owner web/client authenticates to the Backend.
- Owner creates a short-lived pairing challenge.
- Agent enrolls with protocol version 1, pairing code, enrollment idempotency key and client-generated bearer credential.
- Backend stores only digests for pairing code and Agent credential.
- Agent authenticates with bearer credential for heartbeat, command poll, ACK and result.
- Owner lists/views servers and submits commands or revokes/rotates a child credential.
- PostgreSQL stores server state, credential lifecycle, command journal, rate-limit state, enrollment recovery bindings and audit events.

Target v2 path, not implemented:
- One VPS/host maps to one logical installation identity.
- One installation manages N independent child community servers.
- Installation credentials are bound to an asymmetric DPoP key.
- Every child operation checks installation state, child attachment and ownership in the same transaction.
- Installation lifecycle, emergency disable, recovery, child attach/detach and key rotation have durable parent/child records.

### 2.2 Assets requiring protection

| Asset | Security property | Impact if compromised |
|---|---|---|
| Owner session/access token | Confidentiality, integrity, expiry/revocation | Account takeover and unauthorized server control |
| Pairing challenge/code | Confidentiality, one-time use, owner binding | Unauthorized enrollment |
| Agent bearer credential (v1) | Confidentiality, revocation, server scope | Agent impersonation and command/telemetry manipulation |
| Installation private key (v2) | Confidentiality, integrity, non-exportability where feasible | Installation impersonation |
| Public key/thumbprint and key version | Integrity and correct lifecycle binding | Wrong key accepted or stale identity reused |
| Installation/child ownership relation | Integrity and tenant isolation | Cross-account server control |
| Command journal and idempotency | Integrity, ordering, durability | Duplicate, forged, lost or misattributed operations |
| Process generation and heartbeat sequence | Freshness and anti-replay | Stale process regains control or reports false state |
| Audit/security events | Integrity, append-only history, availability | Loss of incident evidence or repudiation |
| PostgreSQL data and migration ledger | Confidentiality, integrity, recoverability | Broad compromise, data loss or stale authorization |
| Agent host and game-server processes | Integrity and isolation | Arbitrary host/process control or persistent compromise |
| Backup, CI artifacts and deployment secrets | Confidentiality, integrity, provenance | Secret disclosure or supply-chain compromise |

### 2.3 Security objectives

- **Authentication:** establish the caller's identity using a credential appropriate to its role.
- **Authorization:** bind each action to the authenticated owner, installation, child and operation.
- **Tenant isolation:** no owner or Agent can access another owner's server.
- **Command integrity:** clients cannot invent command outcomes, process generations or ownership.
- **Freshness:** reject replayed credentials/proofs, stale process generations and stale sequences.
- **Availability:** limit abuse and recover safely without turning uncertain state into authorized state.
- **Auditability:** preserve who initiated a lifecycle change and what happened to every affected command.
- **Recoverability:** stale backup, host loss or key loss must not silently reactivate old access.
- **Least privilege:** Backend, database, Agent and game process each receive only the access required for their role.

## 3. Trust boundaries and data flows

| Boundary | Crosses it | Primary threats |
|---|---|---|
| Internet → HTTPS ingress/reverse proxy | Owner and Agent requests | TLS termination errors, request smuggling, spoofed forwarding headers, denial of service |
| Proxy → Backend application | Client identity, request metadata | Untrusted client IP/identity, header spoofing, incorrect origin allowlist |
| Owner client → owner API | Sessions, CSRF, commands, lifecycle actions | Session theft, CSRF, account takeover, IDOR |
| Agent host → Agent API | Pairing code, bearer token, future DPoP proof, telemetry and command results | Credential theft, replay, malicious host, forged telemetry/results |
| Backend → PostgreSQL | Tenant data, credentials digests, commands, audit | Excessive DB privileges, SQL injection, transaction/race defects, backup exposure |
| Agent process → game-server process | Local commands, files, sockets, process control | Local privilege escalation, arbitrary command execution, process escape |
| VPS/provider → host | VM image, metadata, console, snapshots, disks | Clone identity, snapshot theft, provider account takeover, host replacement |
| Source control/CI → artifact/release | Source, dependencies, build outputs, secrets | Supply-chain compromise, poisoned dependency, secret leakage |
| Backup/recovery environment → production | Database and host recovery state | Stale restore, unauthorized restore, resurrected credentials |

A trust boundary must be enforced by a control at the receiving side. A client-supplied owner ID, server label, IP address, Origin header or installation ID is data, not proof of identity.

## 4. Threat actors and capabilities

| Actor | Assumed capability | Relevant objective |
|---|---|---|
| Unauthenticated internet attacker | Send arbitrary HTTP requests and high request volume | Discover endpoints, abuse pairing/enrollment, exhaust resources |
| Malicious or compromised owner account | Use valid owner session | Control own servers; attempt cross-tenant access or abuse recovery |
| Stolen-session attacker | Possess a valid session/cookie/token | Perform owner actions within session permissions |
| Stolen-Agent-token attacker | Possess a v1 bearer credential | Impersonate that child Agent until revocation |
| Malicious community-server owner | Control own VPS and game-server workload | Attack Backend or other tenants through isolation weaknesses |
| Compromised VPS/root user | Read or alter Agent files/processes and local secrets | Steal credentials, falsify reports, execute commands, persist |
| Malicious/compromised Agent binary | Send validly shaped but dishonest telemetry/results | Misrepresent host/process state and abuse its authorized scope |
| Malicious dependency/build contributor | Influence build inputs or CI workflow | Exfiltrate secrets or ship compromised Agent/Backend code |
| Database operator/attacker | Read or alter DB within obtained privileges | Read metadata/digests, modify authorization, erase or forge state |
| Backup/storage attacker | Access snapshots or restore environment | Extract sensitive data or roll authorization state backward |
| Privileged infrastructure operator | Control ingress, secrets, deployment or DB roles | Bypass application controls if duties are not separated |

The model assumes an owner-controlled community VPS may be hostile. Do not treat a community Agent as a trusted extension of the Backend simply because it enrolled successfully.

## 5. Current implementation facts and controls

The following are source-backed facts for the reviewed branch, not claims about a deployed production environment.

### 5.1 Existing controls

- HTTPS is required by the Agent and owner handlers.
- Agent authentication parses a bearer token and resolves it to `{ communityServerId, credentialId }`.
- Pairing challenges and Agent credentials are stored as SHA-256 digests, not plaintext.
- Pairing redemption locks the challenge row, checks expiry/consumption/revocation, creates the server and credential, consumes the challenge and writes the enrollment recovery binding transactionally.
- Migration 069 makes enrollment recovery bindings immutable and uses restrictive foreign keys.
- Owner identity is taken from the authenticated session; the owner route passes `session.accountId` into Store operations.
- Cookie-authenticated state-changing owner operations require Origin and CSRF validation.
- Owner and Agent handlers validate route/method/body shape and reject unknown request keys in the reviewed paths.
- Pairing, enrollment, heartbeat, poll, ACK, result and owner actions use rate-limit calls.
- Heartbeat checks process generation and monotonic sequence; Store operations recheck credential state after acquiring the child-server lock.
- Owner revoke/rotate locks the child server row, changes credentials and cancels active child commands in one transaction.
- Command cancellation records queued commands as not started and delivered/accepted/running commands as execution unknown.
- Migration 068 makes child audit events append-only through a trigger.
- Key child/command/audit foreign keys use restrictive deletion behavior.

### 5.2 Important current limitations

- V1 is a bearer-token model; possession of the token is sufficient to authenticate the Agent.
- The current credential authenticates exactly one child server, not a parent installation.
- No DPoP proof verification, public JWK binding, nonce endpoint/policy or shared proof replay ledger is implemented in the reviewed v1 handler/store path.
- No parent installation table or child attachment relation exists in the reviewed schema.
- No installation-wide emergency disable, installation revocation, recovery/re-enrollment or compromised-host replacement endpoint exists.
- Owner revoke/rotate affects one child credential; it is not a VPS-wide shutdown.
- Revoking Backend credentials does not prove that the Agent or game-server process has stopped on the VPS.
- Current Store paths lock child server rows; the target v2 parent-first lock order is not implemented.
- Audit 090 found missing structured security-event coverage, operational metrics/alerts and incident runbooks; this audit does not establish that these gaps have since been closed.
- Audit 084 did not establish production DB role separation/RLS or the runtime DB role's effective privileges.
- Audit 091 did not establish scheduled encrypted off-host backups, PITR, production restore drills or complete Agent-host recovery.

## 6. STRIDE threat analysis

### S — Spoofing / identity impersonation

**T-097-01: Stolen v1 Agent bearer credential.**  
An attacker who obtains a token can authenticate as the associated child Agent. Digest-at-rest protects against direct plaintext retrieval from the credential table, but does not protect a token copied from a host, process memory, logs, shell history, backup or operator terminal.

Required controls:
- Keep token out of logs, command lines, environment dumps and support bundles.
- Store it in a protected host secret store with restrictive file/OS permissions.
- Use TLS end-to-end or a tightly controlled trusted TLS termination boundary.
- Provide immediate owner revoke and alert on unusual credential use.
- V2: installation-scoped credential plus DPoP proof bound to ES256/P-256 public key; verify key thumbprint and lifecycle state on every request.
- DPoP must not be described as protection against a fully compromised host: root can often use or steal the private key while controlling the machine.

**T-097-02: Forged owner identity or cross-tenant IDOR.**  
A caller may submit another account's server/installation ID or try to choose an owner ID in request data.

Required controls:
- Derive owner identity only from authenticated session or persisted owner-bound challenge.
- Query by both resource ID and authenticated owner.
- Enforce installation-owner equals child-owner at PostgreSQL boundary using a composite relation/constraint.
- Every child mutation must verify attachment to the authenticated installation inside the same transaction.
- Test guessed IDs, altered path IDs, body owner IDs and concurrent ownership changes.

**T-097-03: Pairing-code theft or unauthorized enrollment.**  
A leaked pairing code can be redeemed by another party before expiry.

Existing mitigations: code digest storage, expiry, one-time redemption lock and account binding. Remaining requirements:
- Display the code only to the authenticated owner and never persist it in application logs.
- Provide explicit revoke/cancel and visible pending-challenge inventory.
- Use short bounded lifetime, account/client rate limits and notification on redemption.
- Bind v2 enrollment to the owner challenge, installation ID, public-key thumbprint and immutable idempotency tuple.
- Do not treat network Origin or source IP as the enrollment secret.

**T-097-04: Clone or duplicate installation identity.**  
A disk image may duplicate installation ID, private key and credentials, allowing two hosts to impersonate one installation.

Required controls: image first-boot identity reset, protected secret creation, duplicate-identity detection, quarantine on conflicting sequence/process evidence and explicit owner recovery. Do not claim software-generated IDs prove physical host uniqueness.

### T — Tampering

**T-097-05: Forged telemetry, process state or command result.**  
An authenticated but malicious Agent can send false CPU/memory/player/process telemetry or lie about command execution. Schema validation prevents malformed values; it cannot prove the values are true.

Required controls:
- Treat telemetry and Agent-reported process state as untrusted observations.
- Never use client-reported player count, result code, elapsed time or status as authority for rewards, billing, bans or competitive outcomes.
- For high-impact operations, verify state through independent Backend/host-supervisor evidence where feasible.
- Record actor and source for every state transition.
- Keep owner commands allowlisted and parameter-validated; never expose arbitrary shell/SQL execution.

**T-097-06: Command parameter or command-scope tampering.**  
An attacker attempts to alter operation, parameters, child ID, command ID or idempotency key.

Required controls:
- Bind command to one child, authenticated owner, allowed operation, immutable parameter fingerprint and idempotency key.
- Agent poll/ACK/result must verify command ownership, current process generation and legal transition.
- Reject changed payload on exact retry.
- Validate parameter schema per operation, not only JSON object type.
- No arbitrary command execution, path injection or unrestricted process arguments.
- Keep command result messages bounded and sanitized.

**T-097-07: Database tampering or over-privileged runtime role.**  
Application compromise may become DB-wide compromise if runtime role can alter migrations, owners, credentials, append-only audit or unrelated tables.

Required controls:
- Separate migration role from runtime API role.
- Grant runtime only required SELECT/INSERT/UPDATE permissions per table/column.
- Deny DDL, TRUNCATE, ownership changes and audit mutation to runtime role.
- Use append-only triggers as defense in depth, not as substitute for privileges.
- Verify effective privileges in disposable PostgreSQL 19 integration tests and read-only production review.
- RLS may be considered as defense in depth, but do not assume it exists; define transaction-local tenant context safely if introduced.
- Parameterize every SQL statement and test authorization predicates under the actual role.

**T-097-08: Migration/branch drift.**  
A migration collision, checksum mismatch or missing historical version may cause wrong schema assumptions or unsafe rollout.

Required controls:
- Reconcile migration ledger and checksums across supported environments before schema changes.
- Preserve provisional version notes; do not renumber or apply migrations based on filename assumptions.
- Take read-only ledger snapshots and test upgrade from representative historical states.
- Never use production schema edits as a substitute for migration history reconciliation.

### R — Repudiation

**T-097-09: Owner denies a command or lifecycle action.**  
Without a durable event containing actor, target, request ID, operation and result, an incident cannot be reconstructed.

Required controls:
- Append-only owner and Agent security events.
- Record authenticated actor identity, resource IDs, action, reason code, idempotency key hash/reference, request/correlation ID, timestamp and outcome.
- Log denials, failed pairing, invalid credentials, replay detection, rate limits and recovery attempts in a privacy-safe structured stream.
- Ensure event delivery/retention and access permissions are tested.
- Do not log bearer tokens, pairing/recovery secrets, DPoP JWTs, private keys, cookies or Authorization headers.

**T-097-10: Audit log deletion or alteration.**  
A database actor may attempt to erase evidence.

Required controls:
- Append-only database policy and restrictive runtime privileges.
- Export security events to a separately controlled log sink with retention and access separation.
- Alert on audit write failure; do not silently continue a sensitive lifecycle operation if its mandatory audit event cannot commit.
- Periodically verify sequence continuity and immutable retention.

### I — Information disclosure

**T-097-11: Secret leakage through logs, telemetry, errors or support bundles.**  
Secrets may leak through exception details, HTTP tracing, proxy logs, CI artifacts, crash dumps or debug output.

Required controls:
- Central redaction policy for Authorization, cookies, pairing codes, credentials, private keys, DPoP proofs and recovery challenges.
- Structured allowlisted logging; never serialize full request headers/body by default.
- Keep public error messages generic and internal diagnostics access-controlled.
- Test redaction with synthetic canary secrets across app, proxy, CI and support bundle paths.
- Keep backups encrypted with separate key custody and least-privilege access.

**T-097-12: Cross-tenant data exposure.**  
List/detail/command endpoints may reveal server metadata or command outcomes to another owner.

Required controls:
- Owner filter in every query and mutation.
- No lookup by resource ID alone for owner-visible data.
- Test both direct IDOR and timing/error behavior for foreign vs nonexistent resources.
- Ensure caches include owner/resource authorization context or avoid caching private responses.
- Do not expose raw host paths, private addresses, environment variables or secret-bearing telemetry.

### D — Denial of service

**T-097-13: Pairing/enrollment/API flooding.**  
Attackers may exhaust CPU, DB connections or rate-limit storage through malformed requests and high-volume retries.

Existing mitigations include request validation and rate-limit calls. Remaining requirements:
- Enforce body-size, header-size, connection and request-time limits at ingress.
- Use trusted client identity only from a verified proxy chain; ignore caller-supplied forwarding headers.
- Rate-limit by account, credential, client and sensitive operation, with bounded storage cardinality.
- Ensure rate limiting fails safely when the store is unavailable; choose explicit fail-closed behavior for enrollment/credential lifecycle actions.
- Bound DB pool, statement timeout, lock timeout and concurrent pairing operations.
- Alert on rate-limit store failures, connection saturation and abnormal challenge creation.

**T-097-14: Expensive or lock-amplifying operations.**  
A malicious authenticated owner/Agent may create contention on child rows or command tables.

Required controls:
- Strict per-account and per-credential limits.
- Bounded command queue per child and one active lifecycle command where intended.
- Deterministic lock order, short transactions, bounded fan-out and deadlock retries only where idempotent.
- Avoid unbounded per-request scans and unbounded child counts.
- Load-test hot-child and many-child installation cases before enabling v2.

**T-097-15: Malicious community VPS attacks availability.**  
A community host can send malformed, oversized, stale or high-rate traffic and may intentionally stop responding.

Required controls:
- Treat each Agent as untrusted; isolate its rate-limit scope.
- No Backend callback or inbound connection to owner VPS is required for ordinary polling.
- Timeouts and heartbeat expiry mark state stale; they do not prove process shutdown or safe reattachment.
- Do not allow one Agent's labels/telemetry to influence global routing or another tenant.

### E — Elevation of privilege

**T-097-16: Agent-to-host privilege escalation.**  
If the Agent runs as root or accepts arbitrary command parameters, a compromised Backend credential or owner command may become full VPS compromise.

Required controls:
- Run Agent under a dedicated unprivileged OS account.
- Use narrowly scoped systemd permissions/capabilities and filesystem access.
- Separate Agent control process from game-server process where feasible.
- Use a fixed operation allowlist and strict parameter schemas.
- Do not pass untrusted strings to a shell; use safe argument-vector process APIs.
- Protect systemd unit, service files, update mechanism and local socket permissions.
- Document which operations legitimately require elevated privileges and isolate them behind a small privileged helper.

**T-097-17: Cross-child or cross-installation privilege escalation.**  
An installation credential may be abused to operate arbitrary child IDs if the Backend trusts caller-supplied IDs without checking attachment.

Required controls:
- Installation authenticates the parent; each request names one child.
- Backend checks parent active state, child active state, owner equality and current attachment in the same transaction.
- Never let installation credential alone authorize arbitrary child IDs.
- Keep v1 credentials server-scoped; do not broaden them during migration.
- Revoke/disable parent must block every child operation after the durable deny boundary.

**T-097-18: CI/deployment secret or artifact compromise.**  
A malicious dependency, workflow change or compromised maintainer token may ship a credential-stealing Agent or Backend build.

Required controls:
- Pin and review dependency changes; enable lockfile integrity and vulnerability scanning.
- Protect release workflows and branch permissions; require review for workflow/secret changes.
- Use short-lived CI credentials and least-privilege repository tokens.
- Do not expose production secrets to untrusted pull-request workflows.
- Generate SBOM/provenance and sign release artifacts where supported.
- Reproducible or independently verified builds are desirable; do not claim them until demonstrated.
- Separate release signing authority from ordinary source write access.

## 7. Cross-cutting attack scenarios

| Scenario | Attack path | Required security outcome |
|---|---|---|
| Owner session stolen | Attacker issues commands or revokes credentials | Session revocation, CSRF/origin checks, step-up authentication for destructive recovery, immutable audit |
| Agent token stolen | Attacker polls/ACKs/results as one child | Immediate child credential revoke, command reconciliation, alert; v2 proof-of-possession reduces token-only theft |
| Pairing code intercepted | Attacker redeems before intended Agent | One-time owner-bound challenge, short expiry, revoke/list, alert and exact enrollment idempotency |
| Malicious owner guesses another child ID | Owner API IDOR | Query/mutation must bind resource to authenticated owner |
| Agent reports false success | Backend accepts dishonest result | Treat result as untrusted; do not grant consequential business outcomes from Agent report alone |
| Host root compromised | Key and process controlled by attacker | Disable/revoke installation, isolate host, clean rebuild, new identity, child quarantine/reconciliation |
| VM image cloned | Two hosts share identity | First-boot reset, duplicate identity detection, quarantine, owner recovery |
| Old VPS reconnects after replacement | Stale Agent uses old credential/process generation | Parent deny state, child attachment fence, reject stale generation and old identity |
| Stale DB backup restored | Old active credential reappears | Keep ingress blocked; reconcile post-backup revocations and command state before enable |
| DB runtime role compromised | Attacker alters owner/credential/commands | Least-privilege DB role, immutable audit export, credential rotation and incident response |
| Proxy trust misconfigured | Attacker spoofs client identity for rate limits/audit | Explicit trusted proxy chain and tests; never trust raw forwarding headers |
| Audit sink unavailable | Lifecycle operation has no durable evidence | Explicit fail policy for security-critical operations and alert; no silent audit loss |

## 8. V2 security architecture requirements

These requirements extend audits 080–096 and are prerequisites, not implementation claims.

### 8.1 Identity and proof of possession
- Installation identity is separate from child server identity.
- Installation key uses ES256/P-256 and a documented JWK thumbprint calculation.
- Backend stores public JWK/thumbprint and credential metadata; private key stays on the host.
- Every authenticated v2 request verifies DPoP signature, method/URL binding, issued-at/expiry policy, nonce policy and replay ledger.
- DPoP `jti` replay control is shared across Backend replicas and fails closed if replay storage is unavailable.
- Pairing challenge, enrollment idempotency, credential version and DPoP `jti` are distinct values.
- DPoP does not replace owner authorization, child attachment checks or host integrity.

### 8.2 Authorization and tenant isolation
- Parent installation state and child attachment are checked transactionally on every child operation.
- Installation owner equals child owner at PostgreSQL boundary.
- One child has at most one active installation attachment.
- Parent disable/revoke blocks every child; child revoke does not silently revoke siblings.
- Existing v1 bearer credentials remain one-server scoped until explicitly retired.
- Owner identity is never accepted from an untrusted request body.

### 8.3 Lifecycle, fencing and recovery
- Parent lifecycle has explicit active/disabled/revoked/decommissioned states.
- Attach/detach/recovery/rotation have immutable idempotency and audit records.
- Detach/reassignment fences process generation and preserves execution uncertainty.
- Delivered/accepted/running commands are never assumed stopped merely because a timeout or credential revoke occurred.
- Lost/compromised key recovery creates a fresh identity; revoked identity is never reactivated.
- Stale backup restore remains blocked until security and command reconciliation completes.

### 8.4 Database and operational boundary
- Runtime DB role has no DDL or audit mutation privileges.
- Migration runner uses a separate controlled role.
- Transactions follow one validated parent-first lock order after coordinated v1 compatibility refactoring.
- Audit/security event writes and outbox state are durable and observable.
- Secret redaction, structured security events, metrics, alerts and incident runbooks are implemented and exercised.
- Backup encryption, off-host retention, restore drills and key custody are independently verified.

## 9. Prioritized risk register

Severity reflects architectural impact and exploitability under the stated threat model. It is not a CVSS score and does not claim a vulnerability has been exploited.

| ID | Severity | Threat / gap | Required treatment |
|---|---|---|---|
| THR-097-01 | Critical | v1 bearer-token theft enables Agent impersonation | Protect token at host, revoke quickly, migrate to DPoP-bound installation identity |
| THR-097-02 | Critical | No installation parent/child authorization model | Implement parent identity, attachment and transactional tenant checks |
| THR-097-03 | Critical | No DPoP verification/replay ledger in reviewed v1 path | Implement v2 proof verification and shared durable replay protection |
| THR-097-04 | Critical | Compromised VPS can control local Agent/process and secrets | Unprivileged Agent, host hardening, emergency disable and clean re-enrollment |
| THR-097-05 | Critical | Parent disable/revocation and child fencing are not implemented | Implement durable parent deny boundary and child reconciliation |
| THR-097-06 | High | DB runtime privilege separation not established | Verify effective grants and separate migration/runtime roles |
| THR-097-07 | High | Proxy/client identity trust chain not established | Document and test trusted proxy configuration |
| THR-097-08 | High | Structured security event/alert coverage incomplete per audit 090 | Implement event pipeline, alert rules and incident runbooks |
| THR-097-09 | High | Stale restore may resurrect revoked credentials/old command state | Fail-closed restore gate and external reconciliation evidence |
| THR-097-10 | High | Clone/replacement may duplicate Agent identity | First-boot reset, clone quarantine and new identity workflow |
| THR-097-11 | High | Agent-reported telemetry/results are not independent proof | Treat as untrusted observations; independently verify consequential outcomes |
| THR-097-12 | High | Agent privilege on VPS could turn command compromise into host compromise | Dedicated OS account, allowlisted operations, no shell interpolation |
| THR-097-13 | High | Owner/API cross-tenant authorization needs systematic adversarial tests | IDOR matrix and DB-boundary ownership invariants |
| THR-097-14 | Medium | Rate-limit dependency/ingress resource exhaustion | Body/connection limits, bounded labels, pool/timeouts and load tests |
| THR-097-15 | Medium | Supply-chain compromise through CI/dependencies/releases | Workflow protection, least privilege, provenance and artifact verification |
| THR-097-16 | Medium | Backup/host recovery operational evidence incomplete | Scheduled drills, measured RPO/RTO and custody controls |

## 10. Required verification programme

No security control should be marked verified solely because a design document describes it. Tests must exercise the actual implementation and deployed configuration.

### 10.1 Authentication and authorization tests
- Missing, malformed, expired, revoked and wrong-scope Agent credentials are rejected.
- Stolen v1 credential can affect only its bound child; sibling and foreign child IDs are rejected.
- Owner A cannot list, inspect, command, revoke or rotate Owner B's server.
- Caller-supplied owner ID has no effect.
- Cookie mutations reject missing/invalid Origin and CSRF proof.
- Bearer owner sessions follow the documented CSRF policy.
- Pairing code is single-use, owner-bound, expires correctly and can be explicitly revoked.
- Exact enrollment retry is idempotent; altered fingerprint conflicts.
- All authentication failure paths avoid secret-bearing error details.

### 10.2 Replay, concurrency and lifecycle tests
- DPoP replay of same `jti` is rejected across replicas.
- Expired/future proof, wrong method/URL, wrong thumbprint and nonce mismatch are rejected.
- Credential revoke vs heartbeat/poll/ACK/result has one serializable outcome.
- Parent disable vs every child operation has one serializable outcome.
- Attach/detach vs command creation/poll is serialized.
- Old installation and process generation are rejected after reassignment.
- Concurrent exact retries create one lifecycle transition.
- Deadlock, DB outage and outbox worker crash fail closed and recover idempotently.

### 10.3 Host and process tests
- Agent runs as a dedicated unprivileged user.
- Agent cannot read unrelated host secrets or write protected system files.
- Untrusted operation parameters cannot invoke a shell or escape allowlisted paths.
- Agent update/package signature is verified before execution.
- Local socket/file permissions prevent other untrusted users from issuing Agent commands.
- Host compromise runbook blocks credentials and preserves child execution uncertainty.
- Clone image boots without inherited identity/credentials.

### 10.4 Database and recovery tests
- Runtime role cannot DDL, TRUNCATE or mutate append-only audit rows.
- Owner/installation/child invariants are enforced at DB boundary.
- Migration runner rejects checksum/version conflicts.
- PostgreSQL 19 concurrency tests cover all lifecycle lock orders.
- Restore from before and after revoke/rotation cannot silently restore old access.
- Audit/outbox failure behavior is explicit and tested.
- Backup encryption, access separation, restore time and retention are verified in an operational drill.

### 10.5 Operational/security tests
- Synthetic secrets are redacted from application, proxy, CI and support logs.
- Alerts fire for credential failures, replay attempts, unusual pairing, disable failures and outbox backlog.
- Rate limits remain bounded under high-cardinality client input.
- Incident responders can revoke/disable without possession of the potentially compromised Agent key.
- Security events can be correlated across request, parent installation, child, process generation and command IDs.
- Release artifacts have traceable source revision and verified integrity.

## 11. Security gates and implementation order

Recommended order to avoid building controls on an unstable identity model:

1. **Close current v1 operational gaps:** verify proxy trust, DB role grants, secret redaction, owner IDOR matrix, body/connection limits and incident event coverage.
2. **Reconcile schema/migration history:** complete audits 072/083 prerequisites before any schema migration.
3. **Implement v2 identity foundation:** installation parent, key binding, owner-bound enrollment and shared DPoP replay protection.
4. **Implement tenant/child authorization:** DB-enforced owner equality, attachment and one global lock order; refactor v1 compatibility paths before mixed operation.
5. **Implement lifecycle security:** parent disable/revoke, credential/key rotation, detach, recovery, durable outbox and child fencing.
6. **Harden host Agent:** protected local key storage, unprivileged service, safe process execution, clone reset and signed update path.
7. **Implement observability and DR:** security event pipeline, alerts, backup custody, restore gate and incident runbooks.
8. **Run adversarial verification:** PostgreSQL 19 race/crash/restore tests, host isolation tests, dependency/artifact checks and load tests.
9. **Enable production gradually:** feature flags, limited canary installations, explicit rollback/disable path and evidence review.

Do not mark a gate complete based on a source-only audit. Require test output, reviewed configuration and operational evidence.

## 12. Out of scope and explicit non-claims

- This audit does not claim a live exploit, breach or malicious owner exists.
- It does not establish the exact production ingress, proxy, firewall, cloud provider, host OS configuration or deployment topology.
- It does not prove the runtime PostgreSQL role's effective grants or that RLS is enabled.
- It does not prove the Agent runs as root or unprivileged; that requires inspection of the actual Agent package/service configuration.
- It does not prove a specific dependency vulnerability or CI compromise.
- It does not certify DPoP cryptography; v2 DPoP is not implemented in the reviewed v1 path.
- It does not claim the current Backend can stop a remote game-server process after credential revocation.
- It does not authorize SQL changes, production access, VPS changes, new paid services or changes to `main`.

## 13. Verification limits

- Confirmed the 097 target file did not exist on the reviewed branch before creation.
- Reviewed current Agent/owner HTTP handlers, PostgreSQL Store sections for authentication, heartbeat, revoke/rotate and command cancellation, migrations 055/068/069, and architecture audits 084, 090–096.
- Source statements describe the checked branch only.
- No live database, production proxy, VPS, Agent host, backup archive or cloud provider was accessed.
- No code, SQL, CI configuration, deployment or VPS state was changed.
- No tests, typecheck, build, CI, penetration test, fuzzing or load test was run.
- No production security certification is implied.

## Final decision

**The current v1 Community Agent has useful server-scoped controls but is not equivalent to the approved v2 installation security architecture.** The highest-priority work is to protect bearer credentials and the host, establish parent/child authorization with a database-enforced ownership invariant, implement DPoP/replay protection, and add durable installation-wide disable/recovery with process fencing. In parallel, verify the production proxy trust chain, DB role separation, secret redaction and incident observability. Treat Agent telemetry and process results as untrusted observations, and never equate Backend credential revocation with physical process termination.
