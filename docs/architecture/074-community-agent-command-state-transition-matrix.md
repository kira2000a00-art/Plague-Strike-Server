# Community Agent Command State-Transition Matrix

**Status:** Source audit complete; remediation design only.  
**Audited ref:** `fix/community-agent-owner-api` (source snapshot reviewed for this document).  
**Related audit:** `073-community-agent-delivery-lease-port-audit.md`.  
**Database/runtime:** No database was queried or changed. No tests were executed for this audit.

## 1. Scope and terminology

This document describes the current Backend owner-API implementation, distinguishes it from the older Delivery Lease branch, and records the target behavior required before a safe implementation.

- **Command status** is the persisted lifecycle state in `community_server_commands`.
- **Audit outcome** is the classification recorded in `community_server_audit_events`; it is not interchangeable with command status.
- **Process generation** fences Agent requests to the process generation currently registered on the server row.
- **Execution uncertainty** means the control plane cannot establish whether an external side effect happened. It must not be interpreted as proof of success or failure.

The current branch has no Delivery Lease columns. Lease behavior below is explicitly marked as old-branch behavior or future design.

## 2. Current transition matrix — owner API branch

| Trigger | Prior status | New status | Generation rule | Expiry behavior | Audit event/outcome |
|---|---|---|---|---|---|
| Owner creates command | — | `queued` | Not applicable | `expires_at` set from configured command lifetime | `command.queued` |
| Agent polls | `queued` | `delivered` | Poll generation must equal current server generation; generation is stored in `delivered_process_generation` | Only unexpired queued commands are selected; expired queued commands are lazily changed to `expired` | No separate delivery audit event in inspected Store |
| Agent ACK accepts | `delivered` | `accepted` | Current server generation and delivered generation must match request | If addressed command is already expired, it is changed to `expired` before ACK evaluation | `command.acknowledged`, outcome `accepted` |
| Agent ACK rejects | `delivered` | `rejected` | Same as accepted | Same expiry check | `command.acknowledged`, outcome `rejected` |
| Agent reports execution started | `accepted` | `running` | Current server generation and delivered generation must match | Expired addressed command is changed to `expired` before result evaluation | `command.result`, outcome `running` |
| Agent reports success | `accepted` or `running` | `succeeded` | Same generation checks | Same expiry check | `command.result`, outcome `succeeded` |
| Agent reports failure | `accepted` or `running` | `failed` | Same generation checks | Same expiry check | `command.result`, outcome `failed` |
| Poll sweep expires queued command | `queued` | `expired` | Runs only after valid current-generation poll | `expires_at <= clock_timestamp()` | No expiry audit event in inspected code |
| ACK/result lazy expiry | `delivered`, `accepted`, or `running` | `expired` | Expiry UPDATE is performed after server and credential locks, before the subsequent generation-filtered command lookup | Only the addressed command is checked | No expiry audit event in inspected code |
| Owner revokes credential | `queued`, `delivered`, `accepted`, or `running` | `cancelled` | Owner authorization; server row locked first | Not conditioned on command expiry | `command.cancelled`; queued → `not_started`, all other active states → `execution_unknown` |
| Owner rotates credential | Same active statuses | `cancelled` | Owner authorization; server row locked first | Not conditioned on command expiry | Same cancellation audit classification |

### Current-state observations

1. The current poll query selects only `queued`. It cannot redeliver a previously delivered command after a lost HTTP response.
2. Current code has no lease expiry timestamp or delivery-attempt counter.
3. `rejected`, `succeeded`, `failed`, `expired`, and `cancelled` are terminal in the inspected request handlers; no normal transition out of them was found.
4. The ACK handler accepts only `delivered` (or an idempotent repeat of the same accepted/rejected status).
5. The result handler accepts `accepted → running`, then `accepted/running → succeeded/failed`; it does not accept `delivered → running`.
6. Expiry UPDATE statements set status, `completed_at`, and `last_transition_at`, but do not append a command-expired audit event or set a dedicated expiry outcome code.
7. The owner credential-change helper records an audit outcome for every cancelled active command. It classifies only `queued` as `not_started`; `delivered/accepted/running` become `execution_unknown`.
8. The HTTP revoke response currently reports `activeCommandOutcome: "unknown_for_delivered_or_running"`; the Store's audit classification also treats `accepted` as `execution_unknown`. Align these descriptions in a future API contract.
9. The current expiry UPDATE in ACK/result is issued before the later query that filters by current `process_generation`. Therefore an addressed command can be lazily expired by a request whose generation will subsequently fail the command lookup. This is not evidence of authorization bypass (the request still needs an active credential), but it is a side effect worth making explicit and testing.
10. No inspected maintenance task independently expires Community Agent commands.

## 3. Delivery Lease branch — behavior not present in current branch

The older `feature/community-agent-control-plane` branch contains migration 058 and a lease-aware poll implementation. Its intended transition additions are:

| Trigger | Prior status | New status | Lease effect | Delivery generation |
|---|---|---|---|---|
| First delivery | `queued` | `delivered` | Set lease to DB time + 30 seconds; increment attempts | Set to polling generation |
| Poll before lease expiry | `delivered` | No transition | Existing lease remains | No redelivery |
| Poll after lease expiry | `delivered` | `delivered` again | Renew 30-second lease; increment attempts | Replace with current generation |
| ACK accepted/rejected | `delivered` | `accepted/rejected` | Clear lease | Retain delivery generation |
| Result running | `accepted` | `running` | Lease already cleared at ACK | Retain delivery generation |
| Result succeeded/failed | `accepted/running` | `succeeded/failed` | Lease already cleared | Retain delivery generation |
| Expiry | `queued/delivered` (poll) or addressed `delivered/accepted/running` (ACK/result) | `expired` | Clear lease | Retain historical generation |

This is **at-least-once delivery**, not exactly-once execution. The 30-second lease is not renewed by the inspected old code, and there is no inspected retry backoff or maximum-attempt policy. A response delayed beyond the lease can overlap a later delivery. Agent-side durable journaling and idempotent handling by command ID are mandatory before enabling redelivery.

Do not port the old ACK/result transaction bodies. Preserve the current branch's server → credential → command lock order and credential recheck.

## 4. Process-generation restart failure mode

The current heartbeat path retires the previous process-generation record and installs the new generation on the server row. The current ACK/result paths require both:

- the request generation to equal `community_servers.process_generation`; and
- the command's `delivered_process_generation` to equal the request generation.

For a command already in `accepted` or `running`:

1. ACK has already advanced it beyond `delivered`.
2. A new heartbeat installs a new process generation.
3. The old generation can no longer pass the server-generation check.
4. The new generation cannot pass the command's delivered-generation check.
5. Current poll selects only `queued`; accepted/running commands are not redelivered.
6. No background expiry worker reconciles the stuck row.

Result: an accepted/running command can remain nonterminal indefinitely after Agent restart, even after `expires_at`.

**Required design:** explicitly reconcile commands attached to a superseded generation. Do not infer whether an external operation succeeded. Record a control-plane terminal classification that preserves execution uncertainty (for example, an explicit `execution_unknown` outcome) and keep lifecycle status separate from audit outcome. Do not silently requeue. A retry must be a new owner-authorized command with a new idempotency key after reconciliation.

## 5. Credential revoke/rotate and concurrency

Current owner revoke/rotate behavior:

- locks the parent server row before changing credentials or command rows;
- revokes active credentials;
- locks active command rows in the same transaction;
- changes `queued/delivered/accepted/running → cancelled`;
- records one `command.cancelled` audit event per affected command;
- labels queued as `not_started` and all other active states as `execution_unknown`.

Current ACK/result behavior also locks server before command and rechecks credential validity after the server lock. Preserve this ordering. Do not import old-branch transaction bodies that may invert the lock graph.

For a future lease constraint requiring a lease exactly while status is `delivered`, cancellation must clear the lease in the same UPDATE. The same applies to every transition away from delivered, including ACK, expiry, and any recovery worker.

## 6. Required remediation sequence

1. Complete installation-scoped Agent protocol design and migration-ledger reconciliation before choosing migration versions.
2. Define command state semantics, including whether `rejected`, `expired`, and `cancelled` remain the terminal statuses and where execution uncertainty is represented.
3. Define expiry audit schema: event type, outcome classification, actor (if any), source trigger, process generation, and timestamps.
4. Define restart reconciliation policy for superseded generations; do not auto-retry uncertain side effects.
5. Port lease-aware redelivery selectively, with a durable Agent command journal and idempotent executor.
6. Define lease renewal, retry backoff, maximum attempts, and operator-visible stuck-command diagnostics.
7. Add a bounded background expiry/reconciliation worker. It must be multi-replica safe, repeatable, and lock server rows before command rows; it must not claim that an external process was stopped.
8. Update the revoke API response wording so it matches the Store's audit semantics for `accepted` as well as `delivered/running`.

## 7. Mandatory database-backed acceptance tests

### State transitions and idempotency
- owner creation writes one queued command and one `command.queued` event;
- same idempotency key + same operation/parameters returns the existing command;
- same key + different operation/parameters conflicts;
- poll delivers only queued, unexpired commands in creation order;
- duplicate ACK of the same accepted/rejected state is idempotent;
- duplicate result of the current state is idempotent;
- illegal transitions return conflict and do not mutate the row;
- rejected/succeeded/failed/expired/cancelled cannot transition back to active.

### Expiry and audit
- queued expiry during poll;
- delivered/accepted/running expiry during ACK/result;
- expired command is not delivered or completed;
- each expiry path writes exactly one durable expiry audit event after the schema is designed;
- expired status, completion timestamp, lease clearing, and audit append commit atomically;
- repeated worker execution does not duplicate audit outcomes.

### Lease and delivery recovery (when ported)
- first delivery sets lease and increments attempts;
- polling before lease expiry does not redeliver;
- lease expiry permits redelivery;
- lost HTTP response after commit is recoverable;
- new process generation cannot bypass an unexpired lease;
- current generation can receive after lease expiry;
- all transitions away from delivered clear lease;
- attempt cap/backoff/renewal follow explicit policy;
- concurrent pollers do not concurrently own the same active lease.

### Restart and credential lifecycle
- restart after queued command classifies it as not started or expires it according to explicit policy;
- restart after delivered command records execution uncertainty and never silently requeues;
- restart after accepted/running reconciles the stuck state;
- old generation cannot ACK/result after replacement;
- new generation cannot falsely complete an old-generation command;
- revoke/rotate cancels active commands and records the correct audit outcome;
- ACK/result racing revoke/rotate has deterministic outcomes and no deadlock;
- cancellation clears any future delivery lease atomically.

### Worker concurrency
- bounded batch processing;
- two worker replicas do not double-process the same command;
- worker vs poll, ACK, result, revoke, and rotate races;
- lock order remains server → credential (when needed) → command;
- worker crash/transaction rollback is safely retried.

## 8. Evidence boundary

Source inspected on `fix/community-agent-owner-api`:

- `src/postgres-community-agent-store.ts`: poll, ACK, result, owner command creation, credential cancellation/revoke/rotate, heartbeat generation update.
- `src/community-server-owner-http-handler.ts`: owner revoke response contract.
- `docs/architecture/073-community-agent-delivery-lease-port-audit.md`: old-branch lease behavior and prior audit findings.

This is a source-level audit only. No CI result, local test, live VPS behavior, or production database state is established by this document.
