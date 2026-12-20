# Community Agent Command Execution Boundary and Reconciliation Proposal

Status: design proposal only; no schema or runtime behavior is changed by this document.

Scope: Plague-Strike-Zombie Community Agent command lifecycle for Windows SCM operations. This proposal addresses the gap between Backend command state and the Agent's durable local execution journal.

## 1. Verified current behavior

The current Windows Agent sequence for an accepted command is:

1. Persist local phase `accepted`.
2. Send Backend result state `running`.
3. Persist local phase `running`.
4. Check command expiry using the Agent's server-time estimate.
5. Persist local phase `executing`.
6. Invoke the fixed SCM controller operation.
7. Persist `executed` or `failed`, then report a terminal result.

The local `executing` write is the durable boundary before the SCM side effect. Backend `running` is sent before that boundary and therefore does not prove that the side effect has started.

Backend currently expires `queued`, `delivered`, `accepted`, and `running` rows when `expires_at` has passed. The active lifecycle-command unique index currently covers `delivered`, `accepted`, and `running`. A terminal result arriving after the row has become `expired` is rejected. The Agent deliberately does not replay a locally `executing` operation after restart; it records `execution_indeterminate` locally.

## 2. Safety invariants

Any implementation must preserve all of the following:

- An operation that may have crossed the durable local `executing` boundary is never automatically replayed.
- Backend expiry must not turn a possibly executed lifecycle operation into an apparently safe-to-retry command.
- A command with an unresolved side effect must continue to block another lifecycle command for the same community server.
- A terminal result may be accepted after the command's delivery deadline if it belongs to the same command, credential, and delivery process generation, and the command has not been administratively resolved.
- A stale process generation must never resolve or mutate a command delivered to another generation.
- The Agent's durable completion journal must not be deleted or reset as a recovery mechanism.
- Operator resolution must be auditable and must not itself execute or replay a Windows service operation.

## 3. Proposed Backend lifecycle

The following state additions are proposed, not implemented:

- `executing`: Agent has durably persisted its local `executing` phase and has explicitly reported that boundary to Backend.
- `execution_indeterminate`: Backend can no longer prove whether a side effect completed. This is a retained, non-replayable state requiring reconciliation.

Proposed transition outline:

| Current state | Event | Next state | Automatic replay |
|---|---|---|---|
| queued | Agent poll/delivery | delivered | No |
| delivered | Agent accepts | accepted | No |
| delivered | Delivery lease expires before acceptance | queued | Yes, subject to generation fencing |
| accepted | Agent reports pre-execution running | running | No |
| accepted/running | Command deadline expires before execution boundary can be confirmed | expired | No side effect is presumed |
| running | Agent durably writes local executing, then reports execution boundary | executing | Never |
| executing | Agent reports succeeded/failed | succeeded/failed | Never |
| executing | Execution observation deadline expires or Agent is lost | execution_indeterminate | Never |
| execution_indeterminate | Valid late terminal result from same delivery generation | succeeded/failed | Never |
| execution_indeterminate | Audited operator reconciliation | reconciled terminal outcome | Never |

Important: the Backend must not infer that `running` is pre-execution merely from its name. The explicit `executing` event is the only positive acknowledgement of the durable local execution boundary. If the deadline expires while Backend still sees `running`, the safe classification is `execution_indeterminate`, not `expired`, because the Agent may have crossed the local boundary while its report was delayed or lost.

The exact semantics for `accepted` expiry require a protocol race review: the Agent's current ordering sends the `running` request before persisting local `running`. The implementation must ensure an accepted command cannot be requeued or have its active lock released while that request may have reached Backend and the Agent may progress. Do not assume a client-side timestamp or timeout proves the request was not processed.

## 4. Active-command uniqueness and retention

The partial unique index must retain the per-server lifecycle lock for all states in which an operation is in flight or ambiguous. At minimum, this includes:

- delivered
- accepted
- running
- executing
- execution_indeterminate

Terminal states (succeeded, failed, rejected, expired, cancelled, and any future reconciled terminal state) may release the lock only when the transition is justified by the protocol or an audited operator action.

Do not add `execution_indeterminate` to a generic expiration/requeue set. Do not clear its delivery generation, pending evidence, or command audit history.

## 5. Late results and fencing

A terminal result for an `executing` or `execution_indeterminate` command may be accepted only when all of these match:

- community server ID;
- active credential ID and non-revoked server/credential;
- command ID;
- the exact `delivered_process_generation` recorded for the command;
- an allowed current state (`executing` or `execution_indeterminate`).

The current server process generation need not equal the command's delivery generation for a terminal result: a successful restart can itself change the observed process generation. This behavior is already covered by the existing result-reporting test and must not regress.

A result from a different delivery generation must not be accepted, even if the command ID is known.

## 6. Operator reconciliation

A future reconciliation workflow must be a separate authenticated owner/operator control plane, not an Agent command and not a general-purpose SQL escape hatch.

Minimum requirements before enabling it:

1. Read-only inspection of the server's current SCM state and process identity, plus the command's immutable audit trail and generation binding.
2. Explicit outcome choices backed by evidence: confirmed completed, confirmed not performed, or still unknown.
3. No automatic retry from the still-unknown outcome.
4. If the outcome is confirmed not performed, a deliberate audited resolution must be required before a new command can be queued.
5. If the outcome is confirmed completed, record the observed result without invoking SCM.
6. Record actor, timestamp from PostgreSQL, evidence/reference, prior state, resolution, and reason code.
7. Require a fresh process-generation/health observation where relevant; do not treat an SCM service state alone as proof that a prior restart or other side effect did or did not occur.
8. Never instruct operators to delete the Agent state file. It contains the local deduplication journal.

The first implementation should not expose this workflow until the evidence model and authorization boundary have been reviewed.

## 7. Migration and rollout requirements

Before writing a migration:

- Inventory every status constraint, index predicate, query, TypeScript union, HTTP state validator, audit event, fixture, and test that references command status.
- Confirm migration ordering and the repository's migration-runner behavior.
- Define compatibility behavior for Agents that do not yet report `executing`.
- Decide whether old protocol-version-1 Agents must be upgraded before the new Backend state machine is enabled. A mixed rollout must not silently treat old `running` reports as the new execution-boundary signal.
- Add migration-upgrade tests against PostgreSQL 19, including pre-existing rows in every current state.
- Add transaction/concurrency tests for expiry racing with the execution-boundary report and terminal-result report.
- Verify that the active-command unique index continues to block a second lifecycle command throughout ambiguity.
- Verify rollback strategy. Do not remove a new status or relax the unique index while unresolved rows exist.

## 8. Explicit non-goals

- Increasing the current command TTL as a substitute for correct lifecycle semantics.
- Replaying `running`, `executing`, or `execution_indeterminate` commands after a timeout or process restart.
- Treating Agent wall-clock timestamps as authoritative.
- Automatically declaring a command failed because the Agent disappeared.
- Implementing arbitrary remote shell execution or operator-provided commands.
- Claiming production readiness based on unit tests or CI alone.

## 9. Implementation gate

No migration or runtime state change is authorized by this proposal alone. Implementation may begin only after the complete status-reference inventory, protocol compatibility decision, and expiry-race test plan are reviewed. Until then, the current fail-closed behavior remains, and this unresolved reconciliation capability remains a release blocker.
