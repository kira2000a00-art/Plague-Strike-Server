# Community Agent Command Delivery, Lease, Redelivery & Exactly-Once Semantics Audit

**Audit:** 103  
**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Branch:** `fix/community-agent-owner-api`  
**Status:** source/schema/test audit; delivery protocol design and release gates.  
**Related audits:** 073–078, 087–088, 094–096, 100–102.  
**Scope:** command enqueue, polling, delivery commit, lost HTTP responses, lease/redelivery, ACK/result idempotency, process-generation fencing, command expiry and duplicate external side effects.

> No tests, build, typecheck, CI, SQL, migration, database, Agent runtime, game process or network fault injection was executed. No source, schema, test, CI or deployment file was changed.

## 1. Executive assessment

**Current v1 command delivery is not recoverable after a lost poll response and must not be described as reliable at-least-once delivery.** The current Backend transaction commits `queued → delivered` before returning the command response. The current branch has no delivery lease, lease expiry, or redelivery path. A command can therefore remain delivered even when the Agent never received it.

A separate and equally important boundary: adding redelivery would provide at-least-once message delivery, not exactly-once execution of an external process action. The Agent needs a durable journal and process-state reconciliation to avoid repeating side effects after uncertain outcomes; audit 078 documents that these are not implemented in the reviewed transport-only Agent package.

Confirmed current strengths:
- Owner command creation is scoped to an authenticated account and child server, uses a server-row lock, and binds the owner idempotency key to the operation and parameters.
- Polling locks the child server, rechecks credential revocation after acquiring the lock, validates the current process generation, expires overdue queued commands, selects one queued command with `FOR UPDATE SKIP LOCKED`, and commits delivery plus process-generation binding atomically.
- ACK and result paths lock the server first, recheck active credentials, validate process-generation binding, and apply explicit state-transition checks.
- Credential revoke/rotate serializes on the same child server row and cancels active commands, distinguishing queued commands (`not_started`) from commands that may have been delivered or executed (`execution_unknown`).
- The database has a unique command ID, unique per-server owner idempotency key, command status constraint and a partial unique index limiting active lifecycle commands.

Critical gaps:
1. **No lease/redelivery:** response loss after delivery commit can strand the command indefinitely.
2. **No delivery attempt/lease fencing:** the schema has no lease token, lease deadline, delivery attempt counter or claim generation for a delivery attempt.
3. **Duplicate ACK/result semantics are state-only:** the Store returns duplicate when the status matches, without proving that the replayed reason/result payload is identical.
4. **Late ACK/result expiry path has a rollback defect already identified in audit 101:** an expiry update can be rolled back when the handler rejects the now-expired transition.
5. **No demonstrated durable Agent journal/executor:** duplicate delivery cannot safely be mapped to exactly-once external execution.
6. **No fault-injection tests for delivery response loss, lease expiry, stale lease holder, duplicate payload conflict or crash around process execution were found in the reviewed test file.**

**Decision:** current delivery is a single committed handoff attempt, not a recoverable delivery protocol. Do not enable remote lifecycle commands in production until a lease/replay contract, exact duplicate semantics, durable Agent journal and fault-injection tests are implemented.

## 2. Evidence reviewed

Current branch:
- `src/postgres-community-agent-store.ts` — `createOwnerCommand`, `pollCommand`, `acknowledgeCommand`, `reportCommandResult`, credential revoke/rotate and command cancellation.
- `src/postgres-community-agent-owner.test.ts` — owner command, poll, ACK/result and credential lifecycle integration test source.
- `migrations/055_community_agent_control_plane.sql` — command table, states, uniqueness and active-command index.
- `migrations/056_community_agent_fencing_and_rate_limits.sql` — process-generation history and delivery-generation binding.
- `migrations/067_community_agent_owner_command_rate_limit.sql`
- `migrations/068_community_agent_credential_lifecycle.sql`
- `migrations/069_community_agent_enrollment_recovery.sql`
- Audits 078, 101 and 102.

The reviewed current schema and Store source do not show a delivery lease or redelivery implementation. The old lease behavior discussed in audit 078 belongs to a different historical branch and is not evidence that this branch implements it.

## 3. Current command lifecycle

### 3.1 Owner enqueue

The Store:
1. Validates account/server identifiers, idempotency key, operation and operation-specific parameters.
2. Rejects `server.update` until signed artifact verification and rollback exist.
3. Begins a transaction and locks the owned, non-revoked `community_servers` row `FOR UPDATE`.
4. Looks up the per-server idempotency key.
5. Returns the original command ID when operation and parameters match; returns conflict when they differ.
6. Otherwise inserts a new `queued` command with an expiry and inserts `command.queued` audit event.
7. Commits before returning.

This protects command creation against duplicate owner requests using the same key, subject to the stored operation/parameter comparison. It does not protect Agent-side execution by itself.

### 3.2 Poll / delivery

The current poll path:
1. Begins a transaction.
2. Locks the server row through the credential join.
3. Rechecks that the credential is still active after acquiring the server lock.
4. Rejects a stale process generation.
5. Marks overdue `queued` commands `expired`.
6. Selects the oldest non-expired `queued` command using `LIMIT 1 FOR UPDATE SKIP LOCKED`.
7. Updates it to `delivered`, records `delivered_at` and `delivered_process_generation`.
8. Commits.
9. Returns the command DTO to the HTTP handler.

The commit happens before the Agent can receive the response. There is no current-branch lease deadline or delivery attempt identity to recover an interrupted response.

### 3.3 ACK

ACK accepts either accepted or rejected. The Store validates the current credential and process generation, then:
- returns `duplicate` if the command status already equals the requested next status;
- otherwise requires the current status to be `delivered`;
- writes the state, optional reason code, acknowledgement timestamp and audit event.

The duplicate branch compares status only. It does not compare the repeated `reasonCode` with the stored `result_code`. For example, a rejected ACK replayed with a different reason can still be treated as duplicate if the command is already rejected. The API contract must decide whether this is intentional state-only acknowledgement idempotency or a conflict; silently calling different payloads the same request is unsafe for auditability.

### 3.4 Result

The result path accepts `running`, `succeeded` or `failed`, with a bounded result code and safe message. It returns duplicate when the stored status already equals the submitted state. That duplicate check does not compare the submitted result code/message with the stored values.

Consequences:
- A retry with the same terminal status but changed result payload is accepted as duplicate rather than identified as a conflicting replay.
- A client cannot use the duplicate response alone to prove that the Backend stored the exact result it is now retrying.
- The Agent must retain and resend the exact original payload; the Backend should persist a request fingerprint and reject a same-command/same-state payload mismatch.

### 3.5 Credential change and process-generation fence

Credential revoke/rotate locks the server row, revokes the old credential, cancels active commands and writes audit evidence. The cancellation path labels queued commands `not_started`, and delivered/accepted/running commands `execution_unknown`.

This is appropriately conservative: Backend revocation prevents further authorized requests after commit, but cannot prove that an already-delivered command was not executed. A lease design must preserve this uncertainty and must not automatically requeue a command after credential change, host replacement or process-generation transition without explicit reconciliation.

## 4. Schema findings

Migration 055 defines:
- `command_id` primary key;
- child-server foreign key with `ON DELETE RESTRICT`;
- per-server unique `idempotency_key`;
- allowed operations and status check;
- `created_at`, `expires_at`, `delivered_at`, `started_at`, `completed_at`;
- partial poll index for `status = 'queued'`;
- partial unique active lifecycle command index for `delivered`, `accepted`, `running`.

Migration 056 adds:
- `delivered_process_generation`;
- `acknowledged_at`;
- `last_transition_at`;
- process-generation history.

The reviewed migrations do **not** add:
- `delivery_lease_id` or equivalent fencing token;
- `delivery_lease_expires_at`;
- `delivery_attempt_count`;
- last delivery attempt timestamp;
- explicit lease owner/Agent installation identity;
- a delivery-retry or lease-expiry index;
- stored ACK/result payload fingerprints;
- a distinct `execution_unknown` command status (it is currently represented in cancellation audit outcome, not as a command status).

A delivery lease must be modeled as a separate delivery-attempt lifecycle, not by overloading `delivered_at` or treating `delivered` as proof that the Agent received the bytes.

## 5. Lost-response and duplicate-delivery failure analysis

| Failure point | Current v1 behavior | Safe target behavior |
|---|---|---|
| Owner POST commits, response lost | Same owner idempotency key can resolve to the existing command ID | Preserve this behavior and verify exact payload binding |
| Poll transaction fails before commit | Transaction rolls back; command remains queued | Next poll may claim it |
| Poll commits delivery, HTTP response lost | Command remains delivered; no current-branch redelivery | Lease expires and same command ID becomes eligible for a new delivery attempt |
| Agent receives command, crashes before durable local write | No durable Agent journal demonstrated | Do not ACK; redeliver same command ID; Agent persists before ACK |
| Agent persists command, ACK response lost | Backend may have committed accepted/rejected; retry path is status-only | Retry same ACK payload; identical fingerprint returns confirmed duplicate, mismatch returns conflict |
| Agent executes action, result response lost | Backend may have committed result while Agent lacks confirmation | Retry exact stored result fingerprint; duplicate confirms identical stored result |
| Lease expires while old Agent is still acting | No lease mechanism currently | Old lease token must be fenced; do not allow a stale attempt to overwrite newer delivery state |
| Credential revoked while command is uncertain | Command is cancelled; audit says execution unknown | Keep command quarantined; reconcile host/process before any replacement action |
| Process generation changes | Delivery is bound to the generation; old generation requests fail validation | Preserve generation fence and prevent old Agent from ACK/result or executing newly claimed work |

## 6. Exactly-once: precise semantics

Exactly-once external execution is not achievable by simply adding a database lease or HTTP idempotency key. PostgreSQL cannot atomically commit with an external process manager's start/stop/restart side effect.

The system must distinguish three properties:

1. **At-most-once delivery attempt:** avoid repeated transmission. This risks losing commands after uncertain response delivery.
2. **At-least-once delivery:** retry after lease expiry, potentially transmitting the same logical command multiple times. This is the appropriate transport target when paired with stable command identity and duplicate-safe Agent handling.
3. **Effectively-once desired-state convergence:** Agent records the command durably, uses an idempotent desired-state reconciler, inspects stable process identity after crashes, and reports the same durable outcome. This is the practical target for supported server lifecycle operations; it is not a universal exactly-once guarantee for arbitrary side effects.

Operation semantics should be explicit:
- `server.start`: converge the named child instance to running; if already running under the expected process identity, do not start a second process.
- `server.stop`: converge to stopped; inspect current process identity before signaling.
- `server.restart`: persist a unique restart phase/attempt and reconcile the old/new process identity. Do not blindly repeat restart after uncertain completion.
- `server.status.refresh`: read-only and safe to repeat, but still deduplicate result records by command ID.

Do not automatically replay an uncertain `server.restart` or any future non-idempotent operation merely because a lease expired.

## 7. Recommended lease/redelivery contract (design only)

The following is a target contract, not implemented behavior.

### 7.1 Claim

- Keep the immutable `commandId` and owner idempotency binding stable across attempts.
- Atomically claim a queued command or an eligible expired delivery lease in one PostgreSQL transaction.
- Assign a fresh unpredictable `deliveryLeaseId` (or monotonically increasing attempt generation) and a bounded `leaseExpiresAt`.
- Increment a bounded/monitored delivery-attempt counter.
- Bind the lease to the authenticated Agent installation and child server; until the parent Installation model exists, do not invent cross-child authorization.
- Return the lease ID/expiry with the command. The Agent must persist the command and lease before ACK.
- Use row locking and an index that supports due-lease selection. Concurrent pollers must not receive the same active lease.

### 7.2 Renew / ACK / result

- ACK and result must carry the active lease fencing token, command ID, child server ID and process generation.
- Reject stale lease tokens after a new attempt is claimed, even if the old Agent later reconnects.
- Define whether lease renewal is supported while a command is running, and cap total lease duration.
- A command accepted/running by the Agent should not be redelivered merely because a short delivery-response lease expired; the lease state machine must distinguish unacknowledged delivery from accepted execution.
- ACK and result transitions must be idempotent by canonical request fingerprint, not merely by status equality.
- A matching replay returns the previously committed outcome. A changed payload for the same logical transition returns a conflict and creates a security/consistency signal.
- Credential revoke, installation disable, process-generation retirement and owner cancellation must fence all active leases atomically under a documented lock order.

### 7.3 Expiry and dead-letter/quarantine

- Expired commands must not be delivered.
- Exhausted delivery attempts must enter a visible quarantined/dead-letter state with operator/owner diagnostics; never silently disappear.
- A command whose Agent accepted it or may have executed it must not return to `queued` automatically.
- Distinguish `delivery_unknown` (Backend committed a lease but cannot know whether Agent received it) from `execution_unknown` (Agent may have started the side effect).
- Define expiry behavior for delivered-but-unacknowledged commands separately from execution timeout behavior.
- Any manual retry of an uncertain side effect must require reconciliation or explicit owner/operator authorization and a new auditable action.

### 7.4 Clock and transaction rules

- Use PostgreSQL time for lease claim/expiry decisions; do not trust Agent wall clocks.
- Claim and lease updates must commit before returning a response.
- Keep the existing server-first lock order consistent with credential lifecycle paths; introduce parent Installation lock first only after all mixed-path lock-order conflicts are resolved.
- Ensure expiration and its audit event can commit even when the incoming ACK/result is rejected as late. Audit 101 documented a path where an expiry UPDATE is followed by ROLLBACK, undoing the expiry transition.
- Use bounded batch recovery for abandoned leases; no unbounded table scan on every poll.

## 8. Required tests before implementation is accepted

### Backend / PostgreSQL 19
- Two concurrent pollers cannot hold the same active lease.
- Poll commits lease, response is dropped, lease expires, same command ID is redelivered with a new lease ID.
- Old lease holder cannot ACK, renew or report result after a new lease is issued.
- Duplicate ACK with identical payload returns confirmed duplicate.
- Duplicate ACK with changed reason returns conflict.
- Duplicate result with identical payload returns confirmed duplicate.
- Same result state with changed result code or safe message returns conflict.
- Credential revoke/rotate racing with lease claim, renew, ACK and result cannot resurrect a lease.
- Process-generation change fences all old-generation attempts.
- Expired queued/delivered/accepted/running states follow separately defined policy and audit transitions.
- Late ACK/result expiry update and audit commit even when request returns conflict/expired.
- Attempt limit and quarantine behavior are bounded, observable and owner-visible.
- Lost COMMIT acknowledgement on claim can be safely resolved without minting a second logical command or accidentally authorizing two live lease holders.

### Agent / process supervisor
- Persist command and lease before ACK.
- Retry ACK/result with identical canonical payload after network loss.
- Crash before journal commit causes no accepted ACK.
- Crash after execution intent but before/after process side effect triggers process inspection, not blind replay.
- Duplicate delivery of the same command ID never creates a second execution intent.
- Same command ID with changed payload or child scope is quarantined.
- Stale lease token cannot authorize a new process action.
- Journal corruption, disk full, host reboot and process kill fail closed.
- Validate desired-state convergence for start/stop and phase reconciliation for restart.

## 9. Priority findings

| Priority | Finding | Disposition |
|---|---|---|
| Critical | Poll commits `delivered` before response; no lease/redelivery in current branch | Implement and fault-test bounded lease/replay before production commands |
| Critical | Agent durable journal/executor not demonstrated | Implement before enabling automatic process actions |
| High | ACK duplicate check compares status, not reason payload | Persist and compare canonical ACK fingerprint |
| High | Result duplicate check compares status, not result payload | Persist and compare canonical result fingerprint |
| High | Stale delivery attempt cannot currently be fenced because lease token does not exist | Add attempt-scoped fencing token |
| High | Credential/process-generation transitions must fence lease and uncertain work | Integrate with revocation and generation lifecycle |
| High | Late ACK/result expiration may be rolled back on rejection (audit 101) | Correct transaction semantics and add PostgreSQL regression tests |
| Medium | No explicit delivery-attempt cap/quarantine state | Define bounded retries and operator visibility |
| Medium | No measured delivery latency/lease-expiry metrics demonstrated | Add bounded-cardinality metrics and alerts |

## 10. Scope and verification statement

This audit is based on source, schema and test-file inspection on `fix/community-agent-owner-api`. It did not run tests, typecheck, build, CI, SQL or migrations; it did not contact an Agent or exercise packet loss, duplicate delivery, process crashes or a live PostgreSQL instance.

No source code, migration, test, CI configuration, deployment file, database or production resource was modified. This document records current behavior, design constraints and acceptance criteria only.