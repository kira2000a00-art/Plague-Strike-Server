# Community Agent Durable Command Journal and Crash-Recovery Audit

**Status:** Source audit and proposed Agent-side contract; no implementation.  
**Backend ref:** `fix/community-agent-owner-api`.  
**Agent source ref:** `feature/community-agent-control-plane`.  
**Reviewed Agent files:** `community-agent/README.md`, `internal/protocol/client.go`, `internal/protocol/client_test.go`, `internal/protocol/types.go`.  
**Reviewed Backend paths:** current Community Agent poll, ACK, result and credential lifecycle paths, plus audits 073–077.  
**Execution boundary:** No Go tests/build, Backend tests, filesystem durability tests, database operations or runtime changes were performed.

## 1. Executive result

The Go module is a transport-only HTTPS client. Its README explicitly states that it does not install a service, launch/stop game servers, persist credentials, or deduplicate commands. The inspected Go source contains HTTP request/response types and protocol validation only; no journal, supervisor, executor, durable credential vault, startup recovery loop, or command deduplication store was found in the reviewed Agent package.

Backend command IDs are stable and suitable as the journal's primary idempotency key. However, current Backend branch and old lease branch have different delivery behavior:
- current owner API branch: poll changes `queued → delivered`; current branch has no lease/redelivery;
- old feature branch: lease-based redelivery after 30 seconds, retaining the same command ID; delivery is at-least-once.

Neither transport behavior provides exactly-once external process execution. A durable Agent journal and an idempotent/reconcilable process supervisor are mandatory before release.

## 2. Current source findings

### 2.1 Agent package

The Go module currently provides:
- HTTPS-only origin validation and standard TLS verification;
- bearer-authenticated HTTP requests;
- enrollment, heartbeat, poll, ACK and result DTOs;
- strict allowlist validation for supported operations and parameters;
- bounded response bodies and structured API errors.

The module does not provide:
- durable enrollment retry tuple or credential storage;
- durable command receipt before ACK;
- unique command journal keyed by `commandId`;
- process supervisor or child-process identity tracking;
- crash recovery or startup reconciliation;
- duplicate execution prevention;
- durable result outbox/retry after result-response loss.

The tests exercise HTTP validation and transport behavior. They do not exercise persistent storage, process lifecycle, crash points or restart recovery.

### 2.2 Backend delivery boundary

Backend poll commits the command state before returning the HTTP response. A command may therefore be committed as delivered even if the Agent never receives the response. In the current owner API branch, a later poll does not redeliver that command because there is no current-branch delivery lease path.

The old feature branch's delivery lease allows a later redelivery after lease expiry. This can produce duplicate delivery and is explicitly at-least-once. The Agent must treat repeated delivery of the same `commandId` as the same logical command, not as permission to execute again.

### 2.3 Identity boundary

The approved target is one Agent installation per VPS/host, managing multiple child game-server instances. The journal must therefore:
- be owned by one installation identity;
- store each command's explicit `communityServerId`;
- reject a command addressed to a child server not attached to this installation;
- keep process generation and child-process identity per child server;
- survive Agent process restarts and OS reboots;
- never use a caller-supplied owner ID as authorization.

The current Go client and current Backend credential model are not yet aligned with this approved parent-installation/child-server topology. Do not implement the journal against the obsolete assumption that one Agent credential maps permanently to one game server.

## 3. Proposed durable journal contract

This is a design proposal, not implemented behavior.

Use a transactional local database for the journal (SQLite is a reasonable first implementation candidate) with durability settings explicitly selected and tested for the target filesystem. A flat JSON file per command is possible but requires careful atomic replacement, file and parent-directory fsync, locking, corruption handling and schema migration. Do not rely on in-memory maps or best-effort file writes.

Minimum durable records:

### 3.1 Installation metadata
- installation ID;
- Backend origin and protocol version;
- protected credential reference (secret itself stored using an OS-appropriate secret mechanism, not ordinary journal rows);
- journal schema version;
- creation and last successful Backend contact timestamps.

### 3.2 Child server runtime
- `communityServerId`;
- configured local server instance ID/path reference;
- current process generation;
- child process PID plus stronger process identity (e.g. start time or platform process handle identity), not PID alone;
- desired and observed process state;
- last heartbeat sequence;
- last reconciliation timestamp.

### 3.3 Command journal
- `commandId` primary key;
- `communityServerId`;
- Backend idempotency key and canonical command payload/hash;
- operation and validated parameters;
- issued/expiry timestamps;
- received timestamp;
- durable state;
- execution attempt identifier;
- process identity before/after operation where relevant;
- sanitized result code/message;
- ACK/result delivery state and retry metadata.

Enforce uniqueness on `commandId`. If the same ID arrives with a different canonical payload or server scope, quarantine it as a protocol/security conflict; never overwrite the existing record.

## 4. Required command lifecycle

Recommended durable state model:

1. `received`: command response parsed and validated in memory, not yet considered safely accepted.
2. `persisted`: complete command and immutable payload hash committed durably to the journal.
3. `accepted`: only after durable persistence, Agent sends Backend ACK accepted. ACK response loss is handled by retrying the same command/state.
4. `execution_started`: intent to execute is durably committed before invoking the process supervisor.
5. `execution_observed`: supervisor has evidence of the resulting process state/identity.
6. `result_pending`: final result is durably stored before sending the Backend result request.
7. `result_confirmed`: Backend has acknowledged the terminal result; journal may be compacted only under a defined retention policy.

Rejection is a separate terminal path: validate and durably record a bounded reason, then ACK rejected. A command that cannot be persisted must not be ACKed accepted.

The journal must not mark a result confirmed merely because an HTTP request was sent. It is confirmed only after a valid Backend response, or after a later authenticated reconciliation proves the same terminal result was committed.

## 5. Crash-point recovery matrix

| Crash point | Durable evidence after restart | Required behavior |
|---|---|---|
| Before command journal commit | No command row | Do not ACK. Poll again; if Backend has already marked delivered, current Backend behavior may strand it. Lease/redelivery or explicit poll replay is required. |
| After journal commit, before ACK | `persisted` row | Do not create a second command. Retry the same ACK for the same command ID and state. |
| After ACK commit, before HTTP ACK response | `persisted` / ACK pending locally | Retry identical ACK. Backend duplicate-state response must be treated as confirmation, not as a new execution request. |
| After accepted ACK, before execution intent commit | Durable accepted row, no execution intent | Safe to resume by writing execution intent, subject to expiry and current authorization checks. |
| After execution intent commit, before process action | Intent exists; action may or may not have started | Reconcile actual process state first. Do not assume the action did or did not occur. |
| During start/stop/restart | Intent exists; process may be transitioning | Inspect the configured child process using a stable process identity and desired-state policy. Avoid blindly launching/stopping a second process. |
| After side effect, before result journal commit | Backend may still show accepted/running; local record may show intent only | Treat as execution unknown until process inspection/reconciliation establishes the outcome. |
| After result journal commit, before result HTTP request | `result_pending` row | Retry the exact stored result payload. |
| After Backend result commit, before HTTP response | `result_pending` row | Retry exact result; Backend duplicate response must confirm the same outcome. Request fingerprinting should reject conflicting payloads. |
| After result response, before local confirmation commit | Backend may be terminal; local row still pending | Retry exact result and persist confirmation after duplicate/success response. |

The first row is a transport/Backend recovery gap, not something a local journal alone can solve: if the Agent never received the command and Backend will not redeliver it, the journal has nothing to recover.

## 6. Execution semantics: no exactly-once claim

Exactly-once execution of arbitrary external side effects cannot be guaranteed merely by a local database transaction plus an HTTP ACK. The local journal and the operating-system process action do not share one atomic transaction.

For supported server lifecycle operations, prefer a desired-state reconciler:
- `server.start` means converge the child instance to running;
- `server.stop` means converge it to stopped, respecting the validated graceful timeout;
- `server.restart` needs an explicit restart operation identity and phase tracking so recovery does not accidentally initiate repeated restarts;
- `server.status.refresh` is read-only and can be repeated.

The supervisor must identify the exact managed process, not terminate arbitrary processes by executable name or PID alone. It must validate executable path, working directory, configured instance ownership, and process identity. A stale PID must never be treated as proof that the original process is alive.

For an interrupted restart, record phases (stop requested, stop observed, start requested, start observed). On recovery, inspect reality and continue only the missing phase. If evidence is insufficient, retain `execution_unknown` and require reconciliation/operator action rather than silently retrying.

## 7. Credential and journal protection

- Store the Agent credential outside ordinary logs and command records; use OS-protected secret storage or a protected systemd credential file on Linux.
- Restrict journal directory/database permissions to the dedicated Agent service account.
- Use encrypted storage only with a defined key lifecycle; encryption without protected key storage does not protect the journal.
- Never log pairing codes, bearer credentials, private keys, or full sensitive command payloads.
- Apply SQLite/file backup and restore policy carefully: restoring an old journal can replay stale commands. Journal rollback must be detected or reconciled with Backend state before execution resumes.
- Cloned VPS images must not inherit a live installation identity, private key, credential, or journal. Image preparation must reset these before enrollment.
- Define journal corruption behavior: fail closed, preserve the damaged database for diagnostics, and require controlled re-enrollment/reconciliation. Do not silently initialize an empty journal against an already enrolled installation.

## 8. Required tests before release

### Storage durability
- process termination during journal transaction;
- power-loss simulation / filesystem crash testing where practical;
- database corruption and schema upgrade;
- disk full, read-only filesystem, permission denial;
- duplicate command ID with same payload and conflicting payload;
- backup restore/rollback detection;
- concurrent poll/worker interactions without duplicate command execution.

### Supervisor crash matrix
- crash before and after each durable state transition;
- crash before process spawn, immediately after spawn, during graceful stop, after process exit and before result persistence;
- PID reuse and stale process metadata;
- multiple child servers with independent progress;
- Agent restart while one child is healthy and another is transitioning;
- restart command recovery without duplicate restart cycles.

### Protocol and Backend integration
- poll response lost before command reaches Agent;
- lease expiry redelivers same command ID;
- Agent journals once and ignores duplicate delivery;
- ACK response lost and exact retry returns duplicate/confirmed;
- result response lost and exact retry returns duplicate/confirmed;
- credential revoke/rotation while commands are pending or running;
- old process generation fenced after Agent restart;
- installation authentication scoped to child `communityServerId`;
- PostgreSQL 19 integration tests plus end-to-end tests with real child processes.

Use fault injection and separate process instances. Unit tests alone cannot establish crash consistency or OS process recovery.

## 9. Release gate

The Agent remains **not deployable** until all of the following exist and are tested:
1. secure enrollment credential persistence and installation identity;
2. durable journal with verified commit durability;
3. command-ID deduplication and payload conflict detection;
4. supervised child-process lifecycle with stable process identity;
5. restart reconciliation and execution-unknown handling;
6. durable ACK/result retry outbox;
7. Backend delivery recovery compatible with the installation-to-many-server topology;
8. PostgreSQL 19 integration and crash-point end-to-end tests.

No Agent implementation, Backend runtime code, migration, schema, workflow or database was changed by this audit.
