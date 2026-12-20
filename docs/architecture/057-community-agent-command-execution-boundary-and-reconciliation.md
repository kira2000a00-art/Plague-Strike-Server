# Community Agent Command Execution Boundary and Reconciliation Proposal

Status: partially implemented on PR #90. Migration 057, Backend transitions, HTTP validation, and Windows Agent execution-boundary acknowledgement are implemented; operator reconciliation and full PostgreSQL concurrency testing remain release blockers.

Scope: Plague-Strike-Zombie Community Agent command lifecycle for Windows SCM operations. This proposal addresses the gap between Backend command state and the Agent's durable local execution journal.

## 1. Verified current behavior

The current Windows Agent sequence for an accepted command is:

1. Persist local phase `accepted`.
2. Send Backend result state `running`.
3. Persist local phase `running`.
4. Check command expiry using the Agent's server-time estimate; if expired, report `expired` without SCM mutation.
5. Persist local phase `executing`.
6. Report `executing` and require a successful Backend acknowledgement.
7. Only then invoke the fixed SCM controller operation.
8. Persist `executed` or `failed`, then report the terminal result.

The local `executing` write is the durable boundary before the SCM side effect. Backend `running` is sent before that boundary and therefore does not prove that the side effect has started.

Backend expires `queued`, `delivered`, and `accepted` rows at deadline, but changes expired `running` rows to retained `execution_indeterminate`. The active lifecycle-command index covers `delivered`, `accepted`, `running`, `executing`, and `execution_indeterminate`. Same-delivery-generation terminal results are accepted from `running`, `executing`, and `execution_indeterminate`. The Agent never replays a locally `executing` operation after restart.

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

The following states are implemented by migration 057 and the current Backend/Agent code:

- `executing`: Agent has durably persisted its local `executing` phase and has explicitly reported that boundary to Backend.
- `execution_indeterminate`: Backend can no longer prove whether a side effect completed. This is a retained, non-replayable state requiring reconciliation.

Proposed transition outline:

| Current state | Event | Next state | Automatic replay |
|---|---|---|---|
| queued | Agent poll/delivery | delivered | No |
| delivered | Agent accepts | accepted | No |
| delivered | Delivery lease expires before acceptance | queued | Yes, subject to generation fencing |
| accepted | Agent reports pre-execution running | running | No |
| accepted | Command deadline expires before the Agent has received the `running` acknowledgement | expired | No side effect is possible under the required Agent ordering |
| running | Command deadline expires before the explicit execution-boundary report | execution_indeterminate | Never |\n| accepted/running/execution_indeterminate | Agent proves its durable local phase is still pre-execution and reports `expired` | expired | Never |
| running | Agent durably writes local executing, then reports execution boundary | executing | Never |
| execution_indeterminate | Same-generation Agent reports the durable execution boundary and receives acknowledgement | executing | Never |
| executing | Agent reports succeeded/failed | succeeded/failed | Never |
| executing | Execution observation deadline expires or Agent is lost | execution_indeterminate | Never |
| execution_indeterminate | Valid late terminal result from same delivery generation | succeeded/failed | Never |
| execution_indeterminate | Audited operator reconciliation | reconciled terminal outcome | Never |

Important: the Backend must not infer that `running` is pre-execution merely from its name. The explicit `executing` event is the only positive acknowledgement of the durable local execution boundary. If the deadline expires while Backend still sees `running`, the safe classification is `execution_indeterminate`, not `expired`, because the Agent may have crossed the local boundary while its report was delayed or lost.

The Agent's durable local phase is authoritative for the pre-execution expiry report: it can send `expired` only while still in `accepted` or `running`, before persisting `executing`. Backend permits that explicit report to resolve `running` or `execution_indeterminate`, because the Agent's ordering guarantees no SCM call occurred before the local `executing` boundary and Backend acknowledgement.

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

The reconciliation workflow is not implemented and must not be approximated by deleting local state or manually changing command rows.

## 7. Migration and rollout requirements

The migration and first runtime changes are implemented. Remaining rollout and verification requirements:

- Continue auditing every status constraint, index predicate, query, TypeScript union, HTTP state validator, audit event, fixture, and test that references command status.
- Confirm migration ordering and the repository's migration-runner behavior on PostgreSQL 19.
- Preserve compatibility for older protocol-version-1 Agents that do not report `executing`: expired `running` becomes `execution_indeterminate`, and same-generation late terminal reports remain accepted.
- Mixed rollout does not treat old `running` reports as the new execution-boundary signal. Older Agents remain no-replay but cannot benefit from the explicit pre-SCM acknowledgement.
- Add migration-upgrade and index-predicate tests against PostgreSQL 19, including pre-existing rows in every current state.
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

The implementation is intentionally incomplete until PostgreSQL concurrency/race tests, operator reconciliation design, and Windows host validation are complete. Implementation may begin only after the complete status-reference inventory, protocol compatibility decision, and expiry-race test plan are reviewed. Until then, the current fail-closed behavior remains, and this unresolved reconciliation capability remains a release blocker.


## 10. Repository status-reference inventory (reviewed at PR #90 HEAD 18038e1)

This is the concrete inventory from the current implementation, not a claim that every historical document or external consumer has been exhaustively searched.

### Database

- `migrations/055_community_agent_control_plane.sql` defines the command status CHECK constraint:
  `queued, delivered, accepted, running, succeeded, failed, rejected, expired, cancelled`.
- The same migration defines the partial unique lifecycle-command index over `delivered, accepted, running`. This is the critical lock that must be extended to `executing, execution_indeterminate` before those states can be written.
- The poll index selects only `queued`; this should remain unchanged.
- `migrations/056_community_agent_fencing_and_rate_limits.sql` adds `delivered_process_generation` and the generation/status lookup index. It does not define command status values.

### PostgreSQL store

- `src/postgres-community-agent-store.ts` poll expiration currently expires `queued, delivered, accepted, running`.
- Poll reclaim currently requeues `delivered` on lease/generation change and `accepted` only on generation change. It never requeues `running`.
- Acknowledgement accepts only a `delivered` row and currently expires `delivered, accepted, running` rows before checking the acknowledgement.
- Result reporting accepts only `running, succeeded, failed`; a `running` result advances only `accepted -> running`, while terminal results currently accept `accepted` or `running`.
- Result reporting currently expires `delivered, accepted, running` before validating the result. This is the specific behavior that must change for `running`: expiration must retain the row as `execution_indeterminate`, and same-delivery-generation terminal results must remain admissible.
- Owner command creation relies on the partial unique index to prevent concurrent lifecycle operations. It does not independently inspect a status list.

### HTTP protocol

- `src/community-agent-http-handler.ts` acknowledgement validation allows `accepted/rejected`.
- Result validation allows `running/succeeded/failed`.
- Adding `executing` requires changing the HTTP validator and the typed store input together. The handler must continue rejecting unsupported keys and states.

### Windows Agent

- `agent/windows/internal/agent/state.go` persists phases `received, accepted, running, executing, executed, failed, rejected`.
- `agent/windows/internal/agent/agent.go` currently sends Backend `running`, persists local `running`, checks expiry, persists local `executing`, then invokes SCM. There is currently no Backend acknowledgement for the local `executing` boundary.
- Recovery from local `executing` changes the local phase to `failed` with `execution_indeterminate`; it does not replay SCM.
- The future ordering must be: persist local `executing` -> report `executing` -> require a successful Backend acknowledgement -> invoke SCM. If the report response is lost or rejected, SCM must not be invoked. After a restart with local `executing`, the Agent must retain the no-replay rule and report an indeterminate outcome or retry only the non-mutating report path according to the final protocol.

### Migration runner and tests

- `src/migration-runner.ts` sorts migrations by numeric-prefix string, takes a PostgreSQL advisory lock, validates the complete applied checksum history before applying pending migrations, and applies each migration plus its history row in one transaction.
- `src/migration-runner.test.ts` exercises ordered application, idempotent second application, and checksum-drift refusal, but skips without `DATABASE_URL`. It is not a PostgreSQL 19 migration-upgrade test by itself.
- `src/postgres-community-agent-store.test.ts` currently asserts expiry of `queued/delivered/accepted/running`, no reclaim of `running`, and rejection of a late terminal result after expiry. These assertions must be deliberately rewritten alongside the new state machine; merely adding status strings would leave the old unsafe semantics in place.

## 11. Required race tests before implementation is considered complete

1. Expiry obtains the server/command locks before the `executing` report: `running -> execution_indeterminate`; a subsequent same-generation `executing` report may be acknowledged, but no SCM side effect occurs until that acknowledgement is received.
2. `executing` report obtains the locks before expiry: `running -> executing`; the expiry worker must not overwrite it as `expired`.
3. Terminal result races with expiry: whichever transaction obtains the locks first, the final row must be terminal or `execution_indeterminate` with a later accepted same-generation terminal result; never replayable.
4. An Agent whose local durable phase is only `accepted` retries `running` after a lost response. Duplicate `running` must be idempotent for the same generation, including after a conservative timeout classification, without authorizing a side effect before the Agent receives the acknowledgement.
5. A different process generation cannot report `executing` or a terminal result for the command.
6. An `execution_indeterminate` row continues to occupy the active lifecycle-command unique index and prevents owner command creation from issuing a second lifecycle operation.
7. A revoked credential cannot advance, resolve, or report a command.
8. PostgreSQL integration tests verify row-lock ordering and partial-index behavior under concurrent transactions, not only SQL-string assertions.

## 12. Remaining compatibility decision

Protocol version 1 Agents currently do not report `executing`. A safe migration can preserve their no-replay behavior by treating expired `running` as `execution_indeterminate` and accepting same-generation late terminal results. New Agents can additionally report `executing`. This is the current compatibility approach. CI and integration tests still need to prove old-Agent terminal reports, retries, expiry races, and the rule that the updated Agent does not invoke SCM until the new execution-boundary acknowledgement succeeds.

No migration or runtime state change is made by this inventory.
