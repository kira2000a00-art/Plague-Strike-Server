# Community Agent Delivery Lease Port Audit

**Status:** Source audit complete; implementation not started.  
**Scope:** Compare `feature/community-agent-control-plane` with `fix/community-agent-owner-api`.  
**Database:** No database was queried or changed.  
**Runtime:** No Agent runtime or live VPS tests were run.

## 1. Executive decision

The old Delivery Lease feature is worth preserving, but it must not be copied wholesale. Port its at-least-once delivery recovery semantics into the current owner-API branch only after the installation-scoped Agent protocol and migration-history blockers are resolved.

The current branch has important security/concurrency corrections absent from the old implementation. A port must preserve those corrections and extend them to every status transition covered by the lease constraint.

## 2. Source evidence

### Old feature branch

- Migration: `migrations/058_community_agent_command_delivery_leases.sql`
- Store: `src/postgres-community-agent-store.ts`
- Focused test: `src/postgres-community-agent-store.test.ts`
- Migration blob: `d596531129eff321d872b0179b858a562ad16092`
- Store blob: `7cb808d61f5f552ab0553e1a38ca0b955db9c90a`
- Test blob: `21849e1cec7062878bf4f6c762e0065b543639a4`

### Current owner API branch

- Store: `src/postgres-community-agent-store.ts`
- Owner integration test: `src/postgres-community-agent-owner.test.ts`
- Store blob: `8c001baaecf29950645c469c47c6ff877e393ef4`
- Test blob: `e8546ca2bba7d6e806abab7411a07e397e12f2b2`

## 3. Old lease schema

Migration 058 adds:

- `delivery_lease_expires_at TIMESTAMPTZ`
- `delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0)`
- A backfill setting the lease of pre-existing `delivered` commands to the current database time, making them immediately eligible for redelivery.
- A check constraint requiring a non-NULL lease exactly while status is `delivered`, and NULL for every other status.
- A partial index on `(community_server_id, delivery_lease_expires_at)` for delivered commands.

The migration is currently present only in the old feature branch among the audited branches. It is not present in `fix/community-agent-owner-api`. Do not apply or renumber it until the migration-ledger reconciliation is complete.

## 4. Old delivery algorithm

The old `pollCommand` transaction:

1. Locks the server and credential rows.
2. Rejects revoked identities and stale process generations.
3. Expires overdue `queued` and `delivered` commands, clearing their lease.
4. Selects the oldest unexpired command whose status is either:
   - `queued`, or
   - `delivered` with an expired lease.
5. Uses `FOR UPDATE SKIP LOCKED`.
6. Marks the command `delivered`, sets the lease to database time + 30 seconds, increments `delivery_attempts`, and records the delivering process generation.
7. Commits before returning the command to the HTTP caller.

This recovers the case where the database commit succeeded but the HTTP response was lost. A poll before lease expiry does not redeliver. The old focused test also changes the process generation and verifies that the new generation does not receive the command before lease expiry, but does receive it after expiry.

The lease is fixed at 30 seconds. The inspected implementation does not renew it, use exponential backoff, or impose a maximum delivery-attempt count.

## 5. ACK and result transitions in the old branch

The old code clears `delivery_lease_expires_at` when:

- `delivered -> accepted`
- `delivered -> rejected`
- `accepted -> running`
- `accepted/running -> succeeded`
- `accepted/running -> failed`
- `queued/delivered -> expired`
- `delivered/accepted/running -> expired` during ACK/result handling.

The status and lease changes occur in the same SQL update. This is necessary to satisfy the migration's check constraint.

The old branch's focused test covers lease expiry/redelivery and process-generation fencing. It does not provide a comprehensive integration matrix for ACK, rejection, running, terminal results, credential revocation, concurrent polling, or restart recovery.

## 6. Differences and required safeguards in the current branch

The current owner-API branch does not contain lease columns or lease-aware polling:

- Poll selects only `queued`.
- Delivery changes `queued -> delivered` without a lease or attempt counter.
- A lost poll response leaves the command delivered without a built-in redelivery path.
- Expiration updates do not clear a lease because no lease exists yet.

However, the current branch includes important corrections that must be retained:

- ACK and result handling acquire the server lock before the command lock.
- Credential validity is rechecked under the server lock.
- Owner revoke/rotate serializes on the server row.
- Credential change cancels active commands and records audit outcomes.
- Integration tests cover ACK-versus-revoke and result-versus-revoke races.

The old branch does not implement these current owner-API lifecycle guarantees. Do not port its ACK/result transaction bodies over the current ones.

## 7. Mandatory changes for a safe future port

When implementation is authorized and the target schema is settled:

1. Add lease columns, constraint, index, and legacy delivered-row backfill through a migration whose version is reconciled with every supported database ledger.
2. Make polling eligible for queued commands and delivered commands whose lease has expired.
3. Set/refresh the 30-second lease, increment attempts, and update delivered process generation atomically with the delivery transition.
4. Preserve the current global lock order: server -> credential -> command. Recheck credential revocation after acquiring the server lock.
5. Clear the lease in every transition away from `delivered`, including:
   - ACK accepted/rejected;
   - result running/succeeded/failed;
   - expiry from polling and from ACK/result paths;
   - owner credential revoke/rotate cancellation.
6. Keep the constraint and all status transitions in agreement. A missed cancellation update would cause a database constraint violation when an active delivered command is cancelled.
7. Preserve command expiration semantics. The old poll sweep expires queued/delivered commands; ACK/result paths also expire delivered/accepted/running commands when called. There is no evidence here of an independent periodic expiration worker.
8. Treat redelivery as **at-least-once**, not exactly-once. The Agent must persist command execution state and make command handling idempotent by command ID. Otherwise an Agent that performed an operation but lost its ACK can execute the same operation again after lease expiry.
9. Define attempt-limit, backoff, lease renewal, and observability policy explicitly before production. The old implementation does not supply these policies.
10. Keep command ownership scoped to the child `communityServerId`; when the approved installation-scoped Agent protocol is designed, the installation credential must not weaken per-instance command scope.

## 8. Required test matrix

The current focused old test is insufficient as the only acceptance evidence. A future port needs database-backed integration tests for:

- first delivery sets lease and increments attempt count;
- repeated poll before lease expiry does not redeliver;
- lease expiry permits redelivery;
- lost HTTP response after commit is recoverable by a later poll;
- process-generation change does not bypass an unexpired lease;
- expired lease permits redelivery to the current generation;
- ACK accepted and rejected clear lease;
- result running, succeeded, and failed clear lease;
- expiry from poll and expiry from ACK/result clear lease;
- credential revoke/rotate cancels delivered commands and clears lease;
- ACK/result versus revoke/rotate races retain the current lock order and have deterministic outcomes;
- concurrent pollers do not deliver the same active lease concurrently;
- restart of the Agent preserves its durable command journal and prevents duplicate side effects;
- attempt counters and any eventual retry cap/backoff behave as specified.

## 9. Decision

**Recommended:** selectively port Delivery Lease semantics after installation-identity protocol design and migration-ledger reconciliation.

**Not approved by this audit:** SQL migration creation/application, runtime changes, wholesale merge of `feature/community-agent-control-plane`, or production deployment.

No database migration was created or applied. No tests were executed as part of this source audit.

## 10. Supplemental audit: expiry after ACK and background maintenance

A follow-up source inspection checked `src/postgres-maintenance.ts`, `src/maintenance.ts`, and the Community Agent Store in both audited branches.

### Finding

No Community Agent command-expiry task exists in the inspected maintenance allowlist or maintenance runner.

Observed lazy-expiry behavior:

- `queued`: expired by `pollCommand` when that server polls.
- `delivered`: expired by `pollCommand` when that server polls; ACK/result handlers also expire the addressed command.
- `accepted` / `running`: expired only when an ACK/result request for that command reaches the Store.
- terminal states: no further expiry transition is expected.

The poll sweep in the old lease branch only targets `queued` and `delivered`. ACK/result paths expire `delivered`, `accepted`, and `running` for the addressed command. The current owner API retains the same lazy-expiry pattern (without lease fields).

The general PostgreSQL maintenance task list is a conservative cleanup allowlist for unrelated records; it does not update `community_server_commands`. The reviewed source therefore provides no evidence of an independent background command-expiry worker.

### Consequence

An `accepted` or `running` command can remain nonterminal in the database after `expires_at` if the Agent stops sending ACK/result requests. This is a state-reconciliation and audit completeness issue. It is not evidence that an expired command can automatically be redelivered: the lease is cleared on ACK, and the poll query does not select accepted/running commands.

### Required future design

Add a bounded, repeatable command-expiry worker or maintenance operation that:

1. selects only expired nonterminal commands;
2. uses bounded batches and row-level locking (e.g. `FOR UPDATE SKIP LOCKED`);
3. respects the same server -> credential -> command lock order where credential/server lifecycle interactions require it;
4. atomically transitions eligible rows to `expired`, clears delivery lease fields, and writes an audit event;
5. distinguishes queued/not-started from delivered/accepted/running/execution-unknown outcomes in audit data;
6. is safe under multiple worker replicas and repeated execution;
7. has database-backed concurrency tests against revoke/rotate and ACK/result races.

Do not let a background expiry task claim that an already-running external process was forcibly stopped. Backend command expiry records control-plane state; actual process cancellation requires a separately authenticated Agent command/confirmation protocol.

This worker is a design requirement, not implemented functionality. No migration or runtime code was changed by this supplemental audit.

### Maintenance execution boundary

The inspected `src/maintenance.ts` is a one-shot CLI requiring an explicit `--dry-run` or `--apply` invocation and database configuration. The inspected source does not establish an automatic scheduler or recurring execution for this command. Therefore even existing maintenance operations must not be described as continuously running based on this CLI alone.

For a future command-expiry worker, avoid a query plan that locks command rows first and then server rows: that would invert the current server -> command lock order. A safer bounded pattern is to claim/lock a bounded set of server rows first (with `SKIP LOCKED`), then for each locked server select and lock its expired command rows, update them and append audit events in the same transaction. Validate the final plan against the actual revoke/rotate, poll, ACK and result lock graphs before implementation.

### Restart after ACK: accepted/running commands can become permanently unreportable

The current ACK/result queries require `server.process_generation = input.processGeneration` and also require the command's `delivered_process_generation` to match the caller. After a new Agent process generation is registered:

- an old Agent generation is rejected by the server-generation check;
- a new Agent generation cannot report the old command's result because the command retains its old `delivered_process_generation`;
- accepted/running commands are not eligible for lease redelivery (the lease was cleared at ACK);
- the inspected Backend has no independent command-expiry worker.

Consequently, an accepted/running command can remain stuck indefinitely after an Agent restart, even after `expires_at`. This is stronger than ordinary lazy-expiry delay: neither the old nor new process generation can complete the normal result transition.

A future recovery design must explicitly reconcile commands belonging to a superseded process generation. It must not guess whether an external operation succeeded. Record a terminal control-plane outcome that communicates execution uncertainty (for example, an explicit `execution_unknown` result/audit classification) and retain the distinction between command lifecycle status and audit outcome. Do not silently requeue an accepted/running operation. Any retry must be a new owner-authorized command with a new idempotency key after reconciliation.
