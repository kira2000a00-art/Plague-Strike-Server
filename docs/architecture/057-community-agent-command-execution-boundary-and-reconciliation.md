# Community Agent Command Execution Boundary and Reconciliation

Status: partially implemented on PR #90. Migration 063, Backend transitions, HTTP validation, Windows and Linux Agent execution-boundary acknowledgement, and PostgreSQL 19 migration/integration race tests are implemented. Operator reconciliation and real Windows host validation remain release blockers; the current race tests are focused cases, not a repeated stress test.

Scope: Plague-Strike-Zombie Community Agent command lifecycle for Windows SCM operations. This proposal addresses the gap between Backend command state and the Agent's durable local execution journal.

## 1. Verified current behavior

The Windows and Linux Agents use the same execution-boundary protocol for accepted commands. The Windows Agent applies it before SCM operations; the Linux Agent applies it before systemd operations.

The Windows Agent sequence for an accepted command is:

1. Persist local phase `accepted`.
2. Send Backend result state `running`.
3. Persist local phase `running`.
4. Check command expiry using the Agent's server-time estimate; if expired, report `expired` without SCM mutation.
5. Persist local phase `executing`.
6. Report `executing` and require a successful Backend acknowledgement.
7. Only then invoke the fixed SCM controller operation.
8. Persist `executed` or `failed`, then report the terminal result.

The Linux Agent follows the equivalent ordering: persist local `executing`, report `executing` to Backend, require an explicit `accepted` response, then invoke systemd. A `duplicate` response means the Backend boundary was already committed; because the Agent cannot prove whether the previous process performed the side effect, it records `execution_indeterminate` and does not invoke systemd. Unexpected or malformed execution-boundary responses also fail closed.

The local `executing` write is the durable boundary before the service-manager side effect. Backend `running` is sent before that boundary and therefore does not prove that the side effect has started.

Backend expires `queued`, `delivered`, and `accepted` rows at deadline, but changes expired `running` and `executing` rows to retained `execution_indeterminate`. The active lifecycle-command index covers `delivered`, `accepted`, `running`, `executing`, and `execution_indeterminate`. Same-delivery-generation terminal results are accepted from `running`, `executing`, and `execution_indeterminate`. The Agent never replays a locally `executing` operation after restart.

## 2. Safety invariants

Any implementation must preserve all of the following:

- An operation that may have crossed the durable local `executing` boundary is never automatically replayed.
- Backend expiry must not turn a possibly executed lifecycle operation into an apparently safe-to-retry command.
- A command with an unresolved side effect must continue to block another lifecycle command for the same community server.
- A terminal result may be accepted after the command's delivery deadline if it belongs to the same command, credential, and delivery process generation, and the command has not been administratively resolved.
- A stale process generation must never resolve or mutate a command delivered to another generation. The `executing` transition additionally requires the server's current generation to equal the delivery generation; terminal results remain bound to the original delivery generation so a successful restart can report completion after rotating the server generation.
- The Agent's durable completion journal must not be deleted or reset as a recovery mechanism.
- Operator resolution must be auditable and must not itself execute or replay a Windows service operation.

## 3. Backend lifecycle

The following states are implemented by migration 063 and the current Backend/Agent code:

- `executing`: Agent has durably persisted its local `executing` phase and has explicitly reported that boundary to Backend.
- `execution_indeterminate`: Backend can no longer prove whether a side effect completed. This is a retained, non-replayable state requiring reconciliation.

Current transition outline:

| Current state | Event | Next state | Automatic replay |
|---|---|---|---|
| queued | Agent poll/delivery | delivered | No |
| delivered | Agent accepts | accepted | No |
| delivered | Delivery lease expires before acceptance | queued | Yes, subject to generation fencing |
| accepted | Agent reports pre-execution running | running | No |
| accepted | Command deadline expires before the Agent has received the `running` acknowledgement | expired | No side effect is possible under the required Agent ordering |
| running | Command deadline expires before the explicit execution-boundary report | execution_indeterminate | Never |
| accepted/running/execution_indeterminate | Agent proves its durable local phase is still pre-execution and reports `expired` | expired | Never |
| running | Agent durably writes local executing, then reports execution boundary | executing | Never |
| executing | Agent reports succeeded/failed | succeeded/failed | Never |
| executing | Execution observation deadline expires or Agent is lost | execution_indeterminate | Never |
| execution_indeterminate | Valid late terminal result from same delivery generation | succeeded/failed | Never |
| execution_indeterminate | Audited operator reconciliation | reconciled terminal outcome | Never |

Important: the Backend must not infer that `running` is pre-execution merely from its name. The explicit `executing` event is the only positive acknowledgement of the durable local execution boundary. If expiry wins the server-row lock before the `executing` report, the command becomes `execution_indeterminate` and the later `executing` report is rejected; the Agent must not invoke SCM.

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

A terminal result for a `running`, `executing`, or `execution_indeterminate` command may be accepted only when all of these match:

- community server ID;
- active credential ID and non-revoked server/credential;
- command ID;
- the exact `delivered_process_generation` recorded for the command;
- an allowed current state (`running`, `executing`, or `execution_indeterminate`).

Pre-execution progress reports (`running`, `executing`) additionally require the current server process generation to equal the delivery generation. An explicit `expired` report is a narrowly scoped cancellation attestation: it may resolve only the exact command, credential, and delivery generation recorded for that command, even if the server has since moved to a newer process generation. The Agent may send it only while its durable local phase is `accepted` or `running`, before persisting `executing`; under the Agent ordering this proves that no SCM side effect was invoked. This exception cannot advance or resolve a command delivered to the newer generation. The current server process generation need not equal the command's delivery generation for a terminal result: a successful restart can itself change the observed process generation. This behavior is already covered by the existing result-reporting test and must not regress.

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

Schema gap confirmed during this review: the current `community_server_audit_events` table (migration 055) stores `actor_account_id`, `event_type`, `command_id`, `outcome_code`, and `occurred_at`, but has no dedicated evidence/reference field or separate reason field. Before implementing operator reconciliation, a forward-only migration and store/API contract must define bounded evidence references and a mandatory reason code; do not overload `outcome_code` with free-form evidence or mutate existing audit rows.

### Status semantics gate — current implementation audit

The database status CHECK constraint permits `cancelled`, but the current PostgreSQL Community Agent store and Agent HTTP handler contain no `cancelled` transition or operator-resolution path. Its presence in the constraint is not evidence that cancellation semantics are implemented.

Do not map an operator's “confirmed not performed” decision to `cancelled` until the command lifecycle contract explicitly defines:
- which actor may perform that transition;
- whether the decision is valid only from `execution_indeterminate`;
- how it is fenced against a concurrent late Agent terminal result;
- whether the transition is immutable and idempotent;
- how the audit event distinguishes operator cancellation from an Agent-originated outcome.

Likewise, do not map “confirmed completed” directly to `succeeded` until the audit model can unambiguously preserve that the status was established by operator evidence rather than an Agent result. The current command status alone cannot represent that provenance.

For now, the only safe implemented outcome for an unresolved command remains `execution_indeterminate`, with the lifecycle lock retained. A read-only inspection capability can be designed separately, but no resolution endpoint or terminal-state mapping is authorized by the current schema.

## 7. Migration and rollout requirements

The migration and first runtime changes are implemented. Remaining rollout and verification requirements:

- Continue auditing every status constraint, index predicate, query, TypeScript union, HTTP state validator, audit event, fixture, and test that references command status.
- Confirm migration ordering and the repository's migration-runner behavior on PostgreSQL 19.
- Preserve compatibility for older protocol-version-1 Agents that do not report `executing`: expired `running` becomes `execution_indeterminate`, and same-generation late terminal reports remain accepted.
- Mixed rollout does not treat old `running` reports as the new execution-boundary signal. Older Agents remain no-replay but cannot benefit from the explicit pre-SCM acknowledgement.
- Migration-upgrade and index-predicate tests against PostgreSQL 19 are implemented in `src/migration-runner.test.ts`, including active-index behavior and lifecycle expiry/result transitions.
- Focused PostgreSQL transaction-race tests are implemented there for expiry racing with a terminal result and with an `executing` report. These use concurrent `Promise.all` calls against the real PostgreSQL 19 CI service and assert the retained final state. Repeated stress testing and broader lock-contention coverage remain useful follow-up verification.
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

The core state transition, Agent execution-boundary handshake, and focused PostgreSQL 19 expiry/result race tests are implemented. Remaining release blockers are an authenticated operator reconciliation workflow and real Windows host validation. The retained `execution_indeterminate` state intentionally blocks further lifecycle commands until that reconciliation capability exists.


## 10. Repository status-reference inventory (originally reviewed at PR #90 HEAD 4712c225)

This inventory was originally reviewed at `4712c225`. It is retained as a historical implementation inventory and is not an assertion that every item below was re-audited at the current PR HEAD. The focused heartbeat-recovery changes added later do not change the command-status inventory below.

This is the concrete inventory from the implementation at that review point, not a claim that every historical document or external consumer has been exhaustively searched.

### Database

- `migrations/055_community_agent_control_plane.sql` defines the original command status CHECK constraint.
- `migrations/063_community_agent_execution_boundary.sql` replaces that constraint to include `executing` and `execution_indeterminate`.
- Migration 063 rebuilds the partial unique lifecycle-command index to cover `delivered, accepted, running, executing, execution_indeterminate`, retaining the server's lifecycle lock throughout ambiguity.
- The poll index selects only `queued`; this should remain unchanged.
- `migrations/056_community_agent_fencing_and_rate_limits.sql` adds `delivered_process_generation` and the generation/status lookup index. It does not define command status values.

### PostgreSQL store

- `src/postgres-community-agent-store.ts` poll expiration marks `queued, delivered, accepted` as `expired` and `running, executing` as `execution_indeterminate`; the latter states keep the active lifecycle lock.
- Poll reclaim currently requeues `delivered` on lease/generation change and `accepted` only on generation change. It never requeues `running`.
- Acknowledgement accepts only a `delivered` row and expires only `delivered/accepted` rows; it does not convert `running` to a safely terminal state.
- Result reporting accepts `running`, `executing`, `execution_indeterminate`, `succeeded`, `failed`, and explicit pre-execution `expired`. `running` advances `accepted -> running`; `executing` advances only `running -> executing` before the deadline; late terminal outcomes are accepted only for the bound delivery generation.
- Result reporting converts expired `running` to `execution_indeterminate` before validating the report; same-generation terminal or explicit pre-execution `expired` reports can then resolve the race safely. An `executing` report is rejected after this transition. Pre-execution progress reports (`running`, `executing`) require the current server process generation to match the delivery generation. Explicit `expired` is the narrow exception described in Section 5: it is bound to the exact command, credential, and original delivery generation, and is allowed only as a pre-execution cancellation attestation from the Agent's durable `accepted`/`running` phase.
- Owner command creation relies on the partial unique index to prevent concurrent lifecycle operations. It does not independently inspect a status list.

### HTTP protocol

- `src/community-agent-http-handler.ts` acknowledgement validation allows `accepted/rejected`.
- Result validation allows `running/executing/execution_indeterminate/succeeded/failed/expired`; unsupported fields and states remain rejected.
- Adding `executing` requires changing the HTTP validator and the typed store input together. The handler must continue rejecting unsupported keys and states.

### Windows Agent

- `agent/windows/internal/agent/state.go` persists phases `received, accepted, running, executing, executed, failed, rejected`.
- `agent/windows/internal/agent/agent.go` sends `running`, persists local `running`, checks expiry, persists local `executing`, reports `executing`, and invokes SCM only after the Backend returns success.
- Recovery from local `executing` reports `execution_indeterminate`; it does not replay SCM. If the execution-boundary response is lost or rejected, SCM is not invoked. The local `executing` record is retained until the Agent can safely report the indeterminate outcome.
- The future ordering must be: persist local `executing` -> report `executing` -> require a successful Backend acknowledgement -> invoke SCM. If the report response is lost or rejected, SCM must not be invoked. After a restart with local `executing`, the Agent must retain the no-replay rule and report an indeterminate outcome or retry only the non-mutating report path according to the final protocol.

### Migration runner and tests

- `src/migration-runner.ts` sorts migrations by numeric-prefix string, takes a PostgreSQL advisory lock, validates the complete applied checksum history before applying pending migrations, and applies each migration plus its history row in one transaction.
- `src/migration-runner.test.ts` exercises ordered application, idempotent second application, checksum-drift refusal, the expanded status constraint, and the active lifecycle unique index for both new states. It runs against PostgreSQL 19 in CI and skips without `DATABASE_URL` locally.
- `src/postgres-community-agent-store.test.ts` covers retained indeterminate expiry, late same-generation terminal results, execution-boundary acceptance/rejection, and explicit indeterminate reporting using focused store-level tests.
- The PostgreSQL-backed section of `src/migration-runner.test.ts` also exercises real concurrent transactions: `pollCommand` races with a late `succeeded` result (terminal state must be retained) and with an expired `executing` report (the command remains `execution_indeterminate`, and the execution-boundary report conflicts). This is focused race coverage, not repeated stress testing or exhaustive lock-contention testing.

## 11. Required race tests before implementation is considered complete

1. Expiry obtains the server/command locks before the `executing` report: `running -> execution_indeterminate`; the later `executing` report is rejected and SCM must not be invoked.
2. `executing` report obtains the locks before expiry: `running -> executing`; the expiry worker must not overwrite it as `expired`.
3. Terminal result races with expiry: whichever transaction obtains the locks first, the final row must be terminal or `execution_indeterminate` with a later accepted same-generation terminal result; never replayable.
4. An Agent whose local durable phase is only `accepted` retries `running` after a lost response. Duplicate `running` must be idempotent for the same generation, including after a conservative timeout classification, without authorizing a side effect before the Agent receives the acknowledgement.
5. A different process generation cannot report `executing` or a terminal result for the command.
6. An `execution_indeterminate` row continues to occupy the active lifecycle-command unique index and prevents owner command creation from issuing a second lifecycle operation.
7. A revoked credential cannot advance, resolve, or report a command.
8. PostgreSQL 19 integration coverage verifies the active partial-index behavior and focused concurrent expiry/result races. Extend with repeated stress runs and broader contention cases before treating the lifecycle as exhaustively race-tested.

## 12. Remaining compatibility decision

The protocol version remains 1. Older version-1 Agents do not report `executing`, but their `running` commands are retained as `execution_indeterminate` at expiry and same-generation late terminal reports remain accepted. Updated Agents report `executing` and require its acknowledgement before SCM. CI has passed on intermediate commits; the current PR HEAD must pass its own complete workflow before this change is considered verified.

Migration 063 and the runtime state changes are present on the PR branch. At PR HEAD `5bc72ec`, both the push and pull-request CI workflows completed successfully, with all three jobs passing in each workflow. This confirms the repository's automated checks for that commit; it does not replace real Windows host validation or the remaining release gates above.

## 13. Existing account authorization boundary — verified at PR HEAD 77c1f27

The repository's current account session is an identity mechanism, not an operator-role system:

- `AuthenticatedSessionRequest` exposes `accountId`, `sessionBindingSecret`, and the `cookie | bearer` transport. It contains no role, privilege, or operator authorization claim (`src/session-http-handler.ts`).
- The session service resolves a valid token to its stored `accountId` and session binding; it does not assign operator roles (`src/session-service.ts`).
- The Community Agent owner route authenticates that session and uses its `accountId` to create the pairing challenge. Cookie transport additionally requires Origin and CSRF validation (`src/community-agent-http-handler.ts`).
- Pairing redemption copies the challenge's `account_id` into `community_servers.owner_account_id`; the enrollment audit event records that account as actor (`src/postgres-community-agent-store.ts`, migration 055).
- Existing owner command insertion locks the target server only when `owner_account_id = input.accountId`, and records that same account in `actor_account_id` (`src/postgres-community-agent-store.ts`).
- The API router mounts the Community Agent handler, but the inspected session and Community Agent contracts do not expose a global operator role or privileged reconciliation capability (`src/api-http-application.ts`).

### Consequence for reconciliation design

A valid account session alone is insufficient authorization for global/operator reconciliation. Reusing the owner check would authorize only the owner of the specific community server and would not establish a separate trusted operator identity. Do not add an `isOperator` flag from request data, infer privilege from account ID, or reuse the Agent credential as an operator credential.

Before implementing reconciliation, the project must explicitly choose and implement a trusted operator authorization source (for example, a separately provisioned server-side operator identity/role with controlled lifecycle and revocation). The contract must define who can grant/revoke it, how requests are authenticated, how privilege is checked for each server, and how operator actions are audited. Until that model exists, keep reconciliation unavailable and retain the `execution_indeterminate` lifecycle lock.



## 15. Operator-principal implementation gap — verified at current PR HEAD

The HMAC primitive is already composed in `src/postgres-api-runtime.ts`, but the runtime registry currently contains only two configured principal classes:
- `matchmaker`, with `reservation:issue` and `match:allocate`;
- `server-orchestrator`, with server registration, maintenance, drain, termination and credential-rotation permissions.

The registry is assembled from process configuration at runtime startup. The current configuration contract has no operator key pair, no `community-agent:reconcile` permission, and no operator-specific route. The shared PostgreSQL nonce store prevents replay; it is not a principal registry and does not provide key revocation or operator lifecycle management.

Therefore a dedicated HMAC operator principal is a technically reusable candidate, not an implemented capability. If selected, its implementation must be separate from both existing keys and must define:
1. a distinct principal identity and narrowly scoped permission, accepted only by the reconciliation route;
2. secure provisioning, rotation and revocation, including how a revoked key stops authenticating across every API process;
3. a break-glass and recovery policy that does not rely on editing database command rows;
4. per-command/server authorization and immutable attribution of the authenticated principal;
5. a documented operational owner for key custody and incident response.

Do not infer that environment-based key replacement alone provides immediate revocation: the current runtime reads configuration at process startup, so deployment/restart and multi-instance rollout semantics would need explicit treatment. Do not implement the route by reusing the server-orchestrator principal or by adding reconciliation permission to its existing permission list.

No runtime configuration, principal, permission, route, or migration is added by this section. Until the operator identity and revocation lifecycle are approved and implemented, reconciliation remains unavailable and `execution_indeterminate` retains its lifecycle lock.

## 14. Existing service-request authentication is not operator authorization — verified at PR HEAD 16c0ae3

The repository already contains a reusable HMAC service-request authentication primitive (src/service-request-auth.ts). The receiver owns the key registry; each key maps to a server-configured principal ID and explicit permissions. Requests bind the HTTP method, exact request target, timestamp, nonce, and body digest to the signature; signature comparison is constant-time, and nonce claims are stored through an atomic shared store. The caller cannot supply its own principal ID or permissions.

This primitive does not currently establish an operator identity for Community Agent reconciliation:

- src/server-config.ts configures the matchmaker service key and an optional server-orchestrator service key. The latter is explicitly granted server lifecycle permissions; neither is an operator-reconciliation principal.
- docs/architecture/022-api-process-bootstrap.md documents those service principals and their bounded permissions. It does not define an operator principal, reconciliation permission, operator provisioning, or operator revocation.
- The existing service authentication contract is service-to-service HMAC authentication, not an end-user login or a complete operator governance model.

### Design constraint

A future operator control plane may evaluate this HMAC primitive as one authentication building block, but must not reuse the matchmaker or server-orchestrator key, silently broaden their permissions, or treat possession of any internal service key as sufficient authorization. Before implementation, define a distinct operator principal and narrowly scoped reconciliation permission, secure provisioning and rotation, revocation behavior, per-server authorization, and immutable audit attribution. If the project instead selects an account-backed operator role, that role needs a separate trusted grant/revoke and authorization contract; it must not be inferred from request fields or ordinary account ownership.

No operator endpoint, key, permission, database role, or migration is added by this documentation update. Reconciliation remains unavailable and execution_indeterminate continues to retain the lifecycle lock.
