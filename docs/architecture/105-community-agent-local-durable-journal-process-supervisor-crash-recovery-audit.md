# Audit 105 — Community Agent Local Durable Journal, Process Supervisor & Crash Recovery

**Backend branch:** `fix/community-agent-owner-api`  
**Agent source branch reviewed:** `feature/community-agent-control-plane`  
**Scope:** Agent enrollment contract, local persistence, command journal, child-process supervision, startup recovery and service lifecycle.  
**Change class:** documentation-only audit. No Agent code, Backend code, SQL, migrations, tests, CI configuration, systemd unit, database or deployment was changed.

## 1. Executive assessment

**The Community Agent is not currently an executable or deployable process supervisor.** The reviewed Go module is a transport client only. It has no local credential vault, installation identity store, durable command journal, process manager, child-server registry, restart reconciliation loop, executable entry point or systemd service unit.

There is also a **critical protocol incompatibility between the reviewed Agent feature branch and the current Backend owner API branch**:

- The Backend enrollment handler requires `protocolVersion`, `pairingCode`, `enrollmentIdempotencyKey`, and a client-generated `agentCredential`.
- The Go Agent's `EnrollmentRequest` contains only `protocolVersion` and `pairingCode`.
- The Backend returns `communityServerId`, `credentialId`, and `protocolVersion`; it does not return the bearer credential.
- The Go Agent's `Enroll` method currently requires a non-empty `agentCredential` in the response.

Therefore, the inspected Go enrollment client cannot complete the current Backend enrollment contract as written. This must be reconciled before implementing durable enrollment storage or claiming an end-to-end Agent flow.

**Release conclusion:** Community Agent local execution, durable recovery and enrollment are not ready. Do not enable remote process-control commands on a VPS until the protocol is reconciled, local state is durable, and crash/fault tests pass.

## 2. Evidence reviewed

### Backend branch `fix/community-agent-owner-api`

- `src/community-agent-http-handler.ts` — enrollment, heartbeat, polling, ACK and result HTTP contracts.
- `src/postgres-community-agent-store.ts` — Backend persistence and command lifecycle.
- `ops/systemd/psz-api.service` — API service deployment settings.
- `docs/architecture/055-community-agent-control-plane-implementation.md`
- `docs/architecture/078-community-agent-durable-command-journal-crash-recovery-audit.md`
- Audits 091, 092, 093, 095, 096, 102, 103 and 104.

### Agent branch `feature/community-agent-control-plane`

- `community-agent/README.md`
- `community-agent/go.mod`
- `community-agent/internal/protocol/client.go`
- `community-agent/internal/protocol/client_test.go`
- `community-agent/internal/protocol/types.go`

The Agent branch contains only the listed Go module and protocol package in the inspected directory tree. The Backend branch does not contain a `community-agent/` directory. These branches were inspected separately; this audit does not claim they are integrated or deployed together.

## 3. Critical finding: enrollment contract mismatch

### 3.1 Backend request contract

The current Backend route validates an exact JSON body containing all four fields:

- `protocolVersion` must equal string `"1"`;
- `pairingCode` must match the pairing-code format;
- `enrollmentIdempotencyKey` must be a UUID;
- `agentCredential` must match the Agent credential format.

The Backend hashes the supplied pairing code and credential, then stores only digests. The enrollment response contains the stable `communityServerId`, `credentialId`, and numeric `protocolVersion`. The plaintext Agent credential is not returned.

This means the Agent must generate and durably persist the credential and idempotency key before sending the first enrollment request. It must retain the exact retry tuple until it can resolve an ambiguous response.

### 3.2 Current Go client contract

The inspected Agent `EnrollmentRequest` has only two fields: `protocolVersion` and `pairingCode`. `Client.Enroll` sends this type. Its response validation requires `AgentCredential` to be non-empty.

That differs from the Backend in both directions:
- request omits two mandatory fields;
- response requires a secret the Backend intentionally never returns.

This is a source-level incompatibility, not a runtime test result. The current Go tests mock a response that includes `agentCredential`; they do not exercise the current Backend handler contract.

### 3.3 Required correction

Before journal implementation, define one versioned enrollment DTO contract and use the same test vectors in Go and TypeScript:

1. Agent generates a cryptographically random bearer credential and UUID idempotency key.
2. Agent durably commits the pairing code, idempotency key, credential and enrollment state before network transmission.
3. Agent sends all required request fields.
4. Backend returns stable server/credential IDs and protocol version only.
5. Agent verifies the response and durably commits those IDs plus enrollment completion.
6. On timeout or ambiguous response, Agent retries the exact same request tuple.
7. On restart, Agent resumes enrollment from the durable pending record; it must not generate a new credential or key for the same unresolved enrollment attempt.

Do not solve the mismatch by making Backend echo the credential. The Backend's digest-only storage and no-secret-echo boundary should remain.

## 4. Current Agent implementation inventory

| Capability | Evidence in reviewed Agent branch | Assessment |
|---|---|---|
| HTTPS client and TLS verification | `protocol/client.go` | Present |
| Bounded HTTP response body | 64 KiB limit in protocol client | Present |
| Redirect refusal | HTTP client's redirect policy | Present |
| Enrollment DTO and request | `protocol/types.go`, `Client.Enroll` | Present but incompatible with current Backend |
| Bearer credential in client object | `Client.credential` string | In-memory only; no persistent vault |
| Heartbeat/poll/ACK/result DTOs | `protocol/types.go` and client methods | Transport only |
| Durable enrollment retry tuple | No storage package found | Absent |
| Installation identity and key lifecycle | No identity package found | Absent |
| Child-server registry / attachment map | No registry package found | Absent |
| Durable command journal | No storage package found | Absent |
| Command payload fingerprint/deduplication | No journal or uniqueness store found | Absent |
| Process supervisor / executor | No supervisor package found | Absent |
| Stable process identity tracking | No process-management package found | Absent |
| Startup recovery / reconciliation | No recovery worker found | Absent |
| Result retry outbox | No durable outbox found | Absent |
| CLI or Agent executable entry point | No `main` package found in reviewed module tree | Absent |
| Community Agent systemd unit | No Agent unit found under current Backend `ops/systemd` | Absent |
| Filesystem/crash integration tests | Protocol tests use a mocked HTTP transport | Absent |

The Agent README itself says the module does not install a service, launch/stop game servers, persist credentials or deduplicate commands. This agrees with the inspected source tree.

## 5. Current protocol behavior and its recovery limits

The current Go client:
- keeps the bearer credential as a field in the in-memory `Client`;
- sends heartbeat and poll requests using the caller-supplied process generation;
- accepts at most one command per poll response;
- validates operation names and parameter shapes;
- exposes ACK and result calls;
- returns structured HTTP errors and parses integer `Retry-After`.

It does not:
- persist a generated process generation;
- persist heartbeat sequence state;
- persist a received command before ACK;
- bind a command to a local installation-to-child attachment registry;
- retain the exact ACK/result request for retry;
- distinguish an HTTP timeout from a confirmed Backend rejection using durable state;
- reconcile a process after Agent restart.

The protocol client has no authority to execute commands. Receiving and validating a command is not equivalent to safely accepting or executing it.

## 6. Approved local architecture

The target topology remains **one logical Agent installation per VPS/host managing multiple independent child game-server instances**. The local state model must reflect this; do not create one unrelated Agent identity per child or share one process state across all children.

### 6.1 Installation state

Persist at minimum:
- immutable `installationId`;
- protocol/schema version;
- Backend origin;
- public identity/key reference and credential lifecycle metadata;
- enrollment state and last successful reconciliation;
- installation disabled/quarantined state;
- local journal integrity/version metadata.

Private keys and bearer credentials must not be stored in ordinary diagnostic logs or command payload rows. Use a narrowly permissioned, OS-appropriate secret mechanism. On Linux/systemd, a protected credential file loaded through systemd credentials is a possible deployment mechanism, but its creation, rotation, backup and recovery procedures must be specified before relying on it.

### 6.2 Child-server registry

For every attached child, persist independently:
- `communityServerId`;
- immutable local instance identifier;
- validated server installation/configuration path;
- desired and observed process state;
- current process generation;
- process identity evidence;
- last heartbeat sequence and timestamps;
- child-specific health and quarantine state.

A command for one child must never resolve to another child's working directory, configuration, process or credentials. Validate attachment and local path ownership before any side effect.

### 6.3 Local command journal

A transactional local database is preferable to ad-hoc files for coordinating command state and deduplication. SQLite is a candidate, not an approved implementation decision. If selected, choose and document journal mode, synchronous/durability settings, busy handling, backup/checkpoint behavior and supported filesystem assumptions. Test those settings on the actual target filesystems.

Minimum command record:
- immutable `commandId` primary key;
- `communityServerId` and installation identity;
- canonical operation and validated parameters;
- canonical payload fingerprint;
- issued/expiry timestamps;
- first received timestamp;
- current durable state and transition timestamps;
- execution attempt/phase identity;
- process identity before and after the operation;
- exact ACK/result payloads or canonical fingerprints;
- retry counters and next retry time;
- bounded result code/message;
- quarantine reason where applicable.

Enforce uniqueness on `commandId`. A repeated ID with identical child scope and payload is a replay of the same logical command. The same ID with changed payload, operation or child scope is a protocol-integrity violation and must be quarantined, not overwritten.

### 6.4 Journal transaction boundary

The Agent must not ACK `accepted` until the complete command, child scope, immutable payload fingerprint and initial state have committed durably.

The command receipt and deduplication check must be one local transaction. The execution intent must be a separate durable transition committed before invoking the process supervisor. The final result must be committed locally before attempting to report it to Backend.

A successful network write is not proof that Backend committed the request. Only a validated response or authenticated reconciliation can confirm ACK/result delivery.

## 7. Command state machine

Recommended local states:

1. `received_uncommitted` — transient memory only; not safe to ACK.
2. `persisted` — immutable command row committed.
3. `ack_pending` — accepted/rejected ACK payload committed locally and awaiting Backend confirmation.
4. `accepted_confirmed` — Backend accepted the durable command.
5. `execution_intent` — exact operation and attempt committed before process action.
6. `executing_or_unknown` — process action may have begun; a crash requires inspection.
7. `execution_observed` — supervisor observed a process state matching the operation's expected postcondition.
8. `result_pending` — exact final result committed locally and awaiting Backend confirmation.
9. `result_confirmed` — Backend confirmed the result.
10. `quarantined` — conflicting payload, corrupt state, stale identity or unresolvable execution ambiguity.

Rejected commands require a durable rejection reason and a retryable ACK outbox. A command that cannot be committed to the journal must not be ACKed accepted.

Do not automatically delete terminal journal rows immediately. Retention and compaction must preserve enough identity and fingerprint data to prevent a delayed duplicate delivery from being executed again.

## 8. Process supervisor contract

The supervisor owns only explicitly configured child instances. It must not execute arbitrary shell strings or trust paths/arguments supplied by an owner command. The current Backend parameter allowlist is narrow; Agent validation must remain independent and stricter where needed.

For each child:
- use a dedicated working directory and configuration;
- resolve executable paths from trusted local configuration;
- use structured process arguments, never shell concatenation;
- track process start identity, not PID alone;
- capture exit status and bounded diagnostics;
- apply graceful stop timeout and a defined forced-stop policy;
- prevent overlapping starts/restarts for the same child;
- permit independent child lifecycles where resources allow;
- report observed state only after process inspection.

A PID alone is not a stable identity because operating systems can reuse PIDs. Record stronger evidence such as process start time and OS boot identity; use platform process handles where available. On Linux, a process supervisor can use pidfds where supported, but this must be a platform-specific implementation detail, not a cross-platform assumption.

The supervisor must not kill a process solely because its executable name matches. It must verify the exact managed instance and ownership before signalling it.

## 9. Crash recovery matrix

| Crash point | Durable evidence | Required recovery |
|---|---|---|
| Before enrollment record commit | No pending enrollment | Do not send request; begin a new explicit enrollment flow |
| After pending enrollment commit, before HTTP request | Exact retry tuple exists | Send the same enrollment request |
| Backend commits enrollment, response is lost | Pending tuple remains | Retry exact tuple; Backend returns stable IDs without revealing credential |
| After enrollment response, before local completion commit | Pending tuple remains | Retry exact tuple and persist returned IDs |
| Poll response arrives, before journal commit | No durable command | Do not ACK; current Backend branch may strand the command because it has no lease/redelivery |
| Command journal commit, before ACK | Persisted command exists | Retry exact ACK; do not execute a second logical command |
| ACK commits at Backend, response is lost | Local ACK remains pending | Retry exact ACK and reconcile duplicate response |
| Execution intent committed, before spawn | Intent exists | Inspect process state before deciding whether to start |
| Process spawned, before PID/start identity persisted | Intent exists, process outcome uncertain | Discover process using trusted instance identity; never blindly spawn again |
| During graceful stop/restart | Phase record exists | Inspect actual process state and continue only the missing phase |
| Side effect completed, before result commit | Intent exists, result unknown | Reconcile actual process; do not blindly repeat restart |
| Result committed locally, before HTTP report | Result outbox row exists | Retry exact result payload |
| Backend commits result, response is lost | Result remains pending | Retry exact result; verify duplicate is the same payload |
| Disk full or journal write fails | No durable transition | Fail closed; do not ACK or execute new commands |
| Journal corruption/schema mismatch | Integrity cannot be established | Quarantine installation and require controlled repair/reconciliation |
| Host reboot | Durable rows and process evidence remain | Reconcile each child before polling/executing new commands |

The current Backend poll path commits `queued → delivered` before returning the response and has no lease/redelivery in this branch. Consequently, the poll-response-loss case cannot be solved by local persistence alone. Backend delivery recovery from Audit 103 must be implemented and tested together with the Agent journal.

## 10. Operation-specific recovery semantics

- `server.start`: desired state is running. If the expected process is already running, reconcile instead of starting another copy.
- `server.stop`: desired state is stopped. Confirm the exact managed process before signalling; do not act on a reused PID.
- `server.restart`: persist a unique restart operation and explicit stop/start phases. After a crash, inspect the old and new process identities; do not blindly repeat the restart.
- `server.status.refresh`: read-only; safe to repeat, but result reporting still uses the durable outbox.

Exactly-once arbitrary external process execution cannot be guaranteed by a local DB transaction and a Backend HTTP request. The practical target is stable command identity, durable intent, idempotent desired-state reconciliation and explicit `execution_unknown`/quarantine when evidence is insufficient.

## 11. Service lifecycle and operating-system integration

The current Backend repository contains `ops/systemd/psz-api.service` for the API, not a Community Agent unit. It does not establish how a Community Agent would start, stop, restart or persist its local state.

A future Agent service definition must specify:
- dedicated unprivileged service account and group;
- explicit writable state directory and restrictive permissions;
- secret injection without environment/log leakage;
- startup ordering and network-unavailable behavior;
- restart policy with bounded backoff;
- graceful shutdown and bounded stop timeout;
- child process ownership and cleanup behavior;
- resource limits and filesystem protections;
- journal backup/restore and disk-space monitoring;
- update/rollback behavior that preserves compatible local journal schemas.

systemd journal output is useful for diagnostics but is not the command journal. systemd documentation distinguishes persistent storage under `/var/log/journal` from volatile storage under `/run/log/journal`; volatile records are lost on reboot. Even persistent logs do not replace transactional command state, deduplication or execution intent. See [systemd-journald.service](https://www.freedesktop.org/software/systemd/man/latest/systemd-journald.html) and [journalctl --sync](https://www.freedesktop.org/software/systemd/man/latest/journalctl.html).

## 12. Security and recovery controls

- Restrict journal and secret directories to the dedicated Agent account; do not grant broad VPS user access.
- Never log pairing codes, bearer credentials, private keys, enrollment retry tuples or unredacted command secrets.
- Do not store private keys or bearer credentials in SQLite plaintext rows, ordinary JSON config or command logs.
- Treat a restored old journal as potentially stale. Reconcile Backend credential, installation, child attachment, process generation and command state before enabling polling.
- A cloned image must not retain installation ID, private key, credential, journal or child process identity. Provide an explicit clone-reset procedure before enrollment.
- If local state is lost or corrupt, fail closed. Do not silently create an empty journal for an already enrolled installation.
- Do not auto-replay commands in `execution_unknown` after credential rotation, installation disable, process-generation change or host replacement.
- Installation-to-child authorization must be checked before journal insertion and again before process execution.

## 13. Required tests before release

### Enrollment and protocol conformance
1. Go request matches the exact current Backend enrollment schema.
2. Go response accepts only the Backend's actual response fields and does not expect the bearer secret to be echoed.
3. Shared request/response fixtures are validated by Go and Backend tests.
4. Enrollment timeout before and after Backend commit retries the exact persisted tuple.
5. Concurrent enrollment retries converge on one stable installation/server/credential identity.

### Journal durability
6. Kill Agent during each journal transaction boundary.
7. Restart after pending enrollment, persisted command, ACK pending and result pending.
8. Disk full, read-only filesystem, permission denial and database busy/lock timeout.
9. Corrupt database, unsupported schema version and interrupted schema migration.
10. Duplicate command ID with identical payload versus changed payload/scope.
11. Backup restore and stale-journal rollback detection.
12. Concurrent poll/result worker access does not duplicate execution intent.

### Supervisor and process recovery
13. Crash before spawn, immediately after spawn, during stop, after exit and before result commit.
14. PID reuse, stale process metadata and OS reboot.
15. Two child servers operate independently; one child failure does not corrupt another child's journal.
16. Duplicate start/stop/restart delivery converges to desired state without duplicate process ownership.
17. Interrupted restart resumes from inspected phase, not from a blind repeated restart.
18. Agent shutdown waits for bounded child cleanup and persists final observed state.
19. Unknown process ownership fails closed rather than signalling an arbitrary process.

### End-to-end delivery
20. Backend poll response loss is recovered by the agreed lease/redelivery protocol.
21. Stale lease/attempt and stale process generation cannot ACK or execute.
22. ACK/result response loss retries exact payload and reconciles the confirmed outcome.
23. Credential revoke/rotation while a command is pending or executing prevents new work and preserves execution uncertainty.
24. All integration tests run against PostgreSQL 19 and real child processes in an isolated test environment.

Use deterministic fault injection and process barriers, not timing sleeps. Unit tests of the HTTP client are insufficient to establish crash consistency.

## 14. Priority findings

| Priority | Finding | Required disposition |
|---|---|---|
| Critical | Agent enrollment DTO is incompatible with current Backend request and response | Reconcile shared protocol contract before further implementation |
| Critical | No durable credential/enrollment retry store | Persist retry tuple before first request; protect secret material |
| Critical | No command journal or deduplication | Implement transactional journal and command-ID/payload conflict handling |
| Critical | No process supervisor or crash reconciliation | Implement per-child desired-state supervisor and stable process identity |
| Critical | Backend poll response loss can strand delivered command | Implement compatible lease/redelivery with stale-attempt fencing |
| High | No durable ACK/result outbox | Store exact payload and retry until confirmed |
| High | No Community Agent executable or systemd unit in reviewed tree | Define service packaging and lifecycle |
| High | No installation/child attachment registry in Agent | Enforce one installation managing N independent children |
| High | No filesystem/process fault-injection tests | Add crash matrix and end-to-end tests |
| Medium | systemd journal may be volatile depending on configuration | Configure diagnostics deliberately; never use it as command state |

## 15. Acceptance criteria

This audit can be closed only when:

- Agent and Backend use one tested enrollment protocol contract.
- Agent identity and enrollment retry state survive process restart and host reboot.
- Credential material is protected and excluded from logs/backups unless encrypted under an approved recovery design.
- Every command is durably journaled before ACK.
- Duplicate command IDs are payload-bound and cannot create duplicate execution intents.
- Each child server has independent process state, process generation and supervisor ownership.
- Startup recovery reconciles actual processes before accepting new commands.
- ACK/result retries are durable and payload-identical.
- Backend delivery leases recover lost poll responses and fence stale attempts.
- Disk failure, journal corruption, process crash, host reboot and credential revocation are covered by automated fault-injection tests.
- PostgreSQL 19 integration and Agent end-to-end test results are recorded as observed evidence.

## 16. Verification boundary

This audit inspected Backend source on `fix/community-agent-owner-api` and Agent source on `feature/community-agent-control-plane`. It compared the actual Go enrollment DTO/client with the current Backend HTTP handler and inspected the Go package/test inventory.

No Go test, `go vet`, build, TypeScript test, typecheck, SQL migration, PostgreSQL query, filesystem crash test, process-supervisor test, CI run or deployment was executed. The absence claims are limited to the inspected repository trees and refs. No runtime behavior is inferred from source-only inspection.

No source code, SQL, migration, test, CI configuration, systemd unit, database state or production resource was changed by this audit.
