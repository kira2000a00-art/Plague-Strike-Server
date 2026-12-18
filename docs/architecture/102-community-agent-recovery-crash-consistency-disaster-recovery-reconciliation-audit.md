# Community Agent Recovery, Crash Consistency & Disaster-Recovery Reconciliation Audit

**Audit:** 102  
**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Branch:** `fix/community-agent-owner-api`  
**Status:** source/configuration audit; recovery contract and release gates.  
**Related audits:** 073–078, 091–096, 100–101.  
**Scope:** PostgreSQL backup/restore, CI restore verification, maintenance retention allowlist, Backend command transaction boundaries, Agent-side durable journal evidence, crash-point behavior, stale-restore reconciliation and disaster-recovery acceptance criteria.

> No production database, backup archive, VPS, running Agent, game process, object-storage target or restore environment was accessed. No test, build, typecheck, CI workflow, migration, SQL, runtime code or deployment was executed or changed.

## 1. Executive assessment

**Community Agent disaster recovery is not release-ready.** The repository has a useful PostgreSQL dump script and a disposable PostgreSQL 19 CI backup/restore exercise. Those establish a local backup-artifact workflow and a CI restore check, not a production recovery capability for the Agent control plane.

Confirmed strengths:
- The backup script uses PostgreSQL custom format, a temporary output, restrictive umask, collision refusal, a lock directory, archive listing validation and a SHA-256 sidecar.
- CI checks the backup checksum, inspects the archive, restores it into a second disposable PostgreSQL 19 database and checks migration count plus a required table.
- Enrollment is transactionally grouped with child-server and credential creation, challenge consumption, immutable enrollment idempotency binding and audit insertion.
- Owner credential revoke/rotate and command creation use explicit transactions and serialize on the child server row.
- Credential-change cancellation records queued commands as not started and delivered/accepted/running commands as execution unknown rather than claiming that remote execution was stopped.
- The current Agent transport package does not demonstrate a durable command journal, process supervisor, protected credential vault or restart reconciliation loop; audit 078 already records this limitation.

Critical gaps:
1. The backup script creates a local archive only. No repository evidence establishes production scheduling, off-host replication, encryption, immutable retention, WAL archiving/PITR, restore monitoring, RPO/RTO or a tested production restore drill.
2. CI's successful disposable-database procedure (as encoded in the workflow) is not proof that it has run successfully for this commit or that a production restore is safe.
3. The current Backend branch commits a command as delivered before returning the poll response and has no delivery lease/redelivery path. If the response is lost before the Agent receives the command, the current branch can strand that command; a local journal cannot recover a command it never received.
4. The reviewed Agent transport does not persist command receipt before ACK, execution intent, result outbox or process identity. Therefore process/host crash recovery and duplicate-side-effect prevention are not implemented.
5. A PostgreSQL restore can roll security and lifecycle state backward: revoked credentials may appear active, later commands/audit/idempotency records may disappear, and old process generations may be accepted unless ingress is gated and external state is reconciled.
6. No installation-parent lifecycle exists in the current v1 schema. The approved one-installation-per-host / many-child-server topology, installation-wide disable, child attachment and host replacement remain target architecture, not implemented behavior.

**Decision:** retain the existing backup script and CI exercise as useful foundations, but classify Community Agent production DR, host recovery and crash-consistent command execution as **NOT DEMONSTRATED / NOT READY**.

## 2. Evidence reviewed

Current branch:
- `scripts/backup-postgres.sh`
- `.github/workflows/ci.yml`
- `src/postgres-maintenance.ts`
- `src/maintenance.ts`
- `src/postgres-community-agent-store.ts`
- `src/postgres-community-agent-owner.test.ts`
- `migrations/055_community_agent_control_plane.sql`
- `migrations/056_community_agent_fencing_and_rate_limits.sql`
- `migrations/067_community_agent_owner_command_rate_limit.sql`
- `migrations/068_community_agent_credential_lifecycle.sql`
- `migrations/069_community_agent_enrollment_recovery.sql`

Existing architecture audits:
- 078 — durable command journal and crash-recovery contract.
- 091 — backup, disaster recovery, retention and business continuity.
- 092–096 — installation lifecycle, v2 identity, attachment, revocation and host recovery.
- 100–101 — data integrity and lifecycle transition safety.

Not inspected:
- production PostgreSQL configuration, replication/WAL archive or actual backup schedule;
- backup destination permissions, encryption keys, retention lock or off-site copies;
- actual backup archives and their checksums;
- deployed Agent binary, host filesystem, local process supervisor or durable local journal;
- provider snapshots, game-server data volumes or external secrets manager;
- live recovery drills, measured RPO/RTO or incident records.

## 3. PostgreSQL backup and restore evidence

### 3.1 Backup script behavior

The inspected `scripts/backup-postgres.sh`:
1. Requires `DATABASE_URL` and `BACKUP_DIR`.
2. Requires `pg_dump` and `pg_restore`.
3. Sets `umask 077`.
4. Creates a UTC timestamped `psz-*.dump` destination.
5. Writes to a `.partial` file and uses a per-output lock directory.
6. Refuses to overwrite an existing archive/checksum/temp file.
7. Runs `pg_dump --format=custom --no-owner --no-privileges`.
8. Checks archive readability with `pg_restore --list`.
9. Writes a SHA-256 sidecar and renames the temporary artifacts into place.

This is a sound local artifact-creation baseline. The script does **not** encrypt, upload, version, make immutable, rotate, prune, restore, perform business-invariant validation, configure WAL archiving/PITR or emit an external backup-success alert.

A checksum sidecar detects accidental corruption only while the sidecar itself remains trusted. If an attacker can replace both archive and checksum, the pair does not prove authenticity. A production design should protect the manifest independently (for example, signed metadata or a separately controlled immutable destination).

### 3.2 What CI actually covers

The inspected CI workflow provisions a disposable `postgres:19` service. Its backup step runs the script, verifies the sidecar, lists the archive, restores into a separate disposable database using `pg_restore --exit-on-error --single-transaction`, then checks migration count and a required table.

That is useful automated evidence encoded in the workflow. This audit did not run the workflow and does not claim the current commit's CI passed. The workflow does not test production backup scheduling, off-host retrieval, encryption-key recovery, WAL/PITR, stale-snapshot rollback protection, Agent private-key recovery, host filesystem recovery or end-to-end game-process reconciliation.

### 3.3 Scope of database backup versus host recovery

The script invokes `pg_dump` against the configured database without a Community-Agent-specific table filter. Therefore, subject to the actual `DATABASE_URL`, PostgreSQL permissions and database contents, the dump is intended to cover the database's dumpable objects—not just Community Agent tables.

That does not include:
- the Agent host's private key or plaintext bearer credential;
- a local Agent command journal or protected secret vault;
- game-server binaries, configuration, save data or process state stored outside PostgreSQL;
- provider-side VPS/network configuration;
- secrets supplied through systemd credentials or other external secret stores.

Do not describe a PostgreSQL dump as a complete VPS/Agent backup.

## 4. Retention and audit-record implications

The maintenance task allowlist in `src/postgres-maintenance.ts` includes selected expired non-Agent challenge/session/rate-limit records. Its comment explicitly retains idempotency, replay-protection and audit records when no approved expiry policy exists. Community Agent pairing, credential, enrollment recovery, command, process-generation and audit tables are not listed as cleanup tasks in the reviewed allowlist.

This is conservative and avoids deleting records needed for security investigations or retry semantics. It also means growth, archival and eventual retention policy for Agent records remain unresolved. Do not add generic cleanup or cascade deletion: append-only records, foreign keys, recovery bindings and command history require an explicit legal/security retention policy and tested archival semantics.

Backup retention is a separate concern from database-row cleanup. The inspected backup script has no generation-retention or pruning behavior.

## 5. Crash consistency: Backend transaction boundaries

### 5.1 Enrollment and uncertain commit acknowledgement

The inspected enrollment Store transaction groups:
- child server insertion;
- credential digest insertion;
- pairing challenge consumption;
- immutable enrollment idempotency binding;
- audit event insertion;
- commit.

The owner integration test source includes a simulated lost COMMIT acknowledgement and retries the same enrollment idempotency tuple. This is a strong source-defined recovery scenario. The test was not executed during this audit.

The guarantee is limited to retrying the same enrollment attempt while its original idempotency binding and referenced rows remain available. It is not a replacement-host recovery protocol and does not recover the plaintext credential or private key.

### 5.2 Command delivery and response loss

The current `pollCommand` path changes a queued command to `delivered` inside a transaction and commits before the HTTP response is returned. The current branch does not include a delivery lease/redelivery path.

Failure sequence:
1. Backend commits `queued → delivered`.
2. Agent never receives the HTTP response (network loss, proxy reset, Agent crash or host interruption).
3. Agent has no durable command receipt because it never received the command.
4. A later poll selects queued commands only; this delivered command is not eligible for redelivery in the reviewed current branch.

This is a concrete recoverability gap. The older lease-based design described in audit 078 was from a different branch and must not be assumed to exist in this branch. Any future redelivery must preserve the same command ID and explicitly define at-least-once delivery; it must not imply exactly-once process execution.

### 5.3 Agent receipt, ACK and external side effects

Audit 078 and the reviewed Agent source describe a transport-only client. No durable local journal or process supervisor was demonstrated. The required ordering remains:
- persist and fsync/commit the immutable command receipt before ACK accepted;
- persist execution intent before invoking an external process action;
- reconcile actual process identity/state after any crash around a side effect;
- persist the exact terminal result before sending it;
- retry the same stored result until Backend confirmation is durably recorded.

A local database transaction cannot be atomic with an operating-system process start/stop/restart. Therefore exactly-once execution of arbitrary external side effects must not be claimed. The safe target is durable at-least-once message handling plus idempotent desired-state reconciliation and explicit execution-unknown states.

### 5.4 Credential revoke/rotate during uncertain execution

The reviewed owner Store locks the child server row, revokes or rotates credentials, cancels active commands and writes audit evidence in a transaction. Queued commands are recorded as not started; delivered/accepted/running commands are recorded as execution unknown.

This is the correct conservative semantic boundary: Backend credential revocation prevents future authenticated control-plane operations after the transaction is committed, but does not prove the old Agent process stopped or undo an already-started external operation. The host must be fenced/reconciled separately.

## 6. Stale restore and security rollback hazards

Restoring an older valid database snapshot can be operationally successful and still be unsafe.

Potential rollback effects:
- a credential revoked after the snapshot may appear active again;
- a later credential rotation or installation disable may disappear;
- owner changes, challenge consumption, idempotency bindings or audit events may roll backward;
- commands created/cancelled/completed after the snapshot may be absent or appear in earlier states;
- a process generation retired after the snapshot may no longer be fenced;
- replay-protection or rate-limit state may be older than the events already observed by the live Agent fleet.

A valid checksum proves neither freshness nor that the restored security state is current.

### Mandatory restore gate

After any restore, **Community Agent ingress and command delivery must remain disabled** until a recovery controller/operator has:
1. recorded the restore point and established the expected recovery timestamp;
2. compared restored credential/key revocations and installation disable state with an independently protected security ledger or owner-approved recovery evidence;
3. reconciled owner-to-installation and installation-to-child mappings (once the parent model exists);
4. fenced old/replaced hosts and rejected cloned installation identities;
5. reconciled each child process generation and observed process identity;
6. classified every nonterminal command as not-started, confirmed-running, completed, or execution-unknown;
7. prevented automatic replay of any non-idempotent command whose execution is uncertain;
8. reconciled enrollment/rotation idempotency and replay-protection state;
9. written a durable recovery audit record and received explicit approval to re-enable ingress.

If an independently protected revocation ledger does not exist, the restore procedure must use fail-closed credential invalidation and owner-authorized re-enrollment rather than assuming restored credentials are still valid.

## 7. Recovery matrix

| Failure / crash point | What the repository demonstrates | Required recovery behavior |
|---|---|---|
| API process exits before DB commit | Transaction code rolls back on caught error; no fault-injection result in this audit | Retry only with the same idempotency key where the API contract supports it |
| DB commit succeeds but HTTP response is lost | Enrollment has source-defined idempotency retry coverage; command poll does not have equivalent current-branch redelivery | Resolve enrollment from its immutable binding; add command delivery recovery without changing command identity |
| Poll commit succeeds but Agent never receives response | Command remains delivered in current branch; no current-branch lease/redelivery found | Do not silently expire or duplicate; implement explicit lease/replay protocol and tests |
| Agent receives command but crashes before durable receipt | No local durable journal demonstrated | Do not ACK accepted; recover through same command ID redelivery |
| Agent persists receipt but crashes before ACK | Journal not implemented | Retry ACK for same command ID and state |
| Agent crashes around process side effect | No supervisor/journal reconciliation demonstrated | Mark execution unknown and inspect stable process identity before acting again |
| Agent stores result but result response is lost | Durable local result outbox not demonstrated | Retry exact stored result; Backend must distinguish exact replay from conflicting payload |
| PostgreSQL primary is lost | Production replication/PITR not demonstrated | Restore to approved point; keep Agent ingress disabled pending reconciliation |
| Old snapshot restored | No stale-restore gate implemented/demonstrated | Reconcile revocations, ownership, process generations and command state before re-enable |
| VPS lost or compromised | No complete host replacement/clone reset workflow demonstrated | Disable old identity, fence host, preserve child history, issue fresh installation identity/key after owner authorization |

## 8. Required target architecture

Before production use, the recovery design must align with the approved topology: one logical Community Agent installation per VPS/host, managing multiple independent child game-server instances.

Required components:
- Installation-scoped cryptographic identity and protected private-key storage.
- Child-scoped process generation, heartbeat, command journal and process identity.
- Durable local journal with schema versioning, atomic transactions, disk-full/corruption handling and tested fsync/durability settings.
- Command receipt, execution intent and result outbox keyed by immutable command ID.
- A current-branch Backend delivery lease or equivalent explicit replay mechanism with bounded expiry and stable command identity.
- Exact duplicate ACK/result semantics, including payload fingerprint conflict detection.
- Installation-wide disable/revoke and host-replacement fencing, with owner-authorized recovery.
- Independent, tamper-resistant record of security revocations/disable events that can be consulted after restoring an older database snapshot.
- Production PostgreSQL backup encryption, off-host immutable copies, retention, monitoring and tested PITR/restore procedures.
- Separate backup/recovery treatment for Agent host secrets and game-server data; never put plaintext private keys in ordinary database dumps or logs.

The parent Installation entity, installation-level key lifecycle and child attachment history remain unimplemented in the reviewed v1 branch. Do not bolt host recovery onto the current child-scoped bearer model without the parent/child schema and lock-order design being reconciled.

## 9. Required tests and operational acceptance gates

### Backend / PostgreSQL
- Lost poll response after delivery commit; prove bounded redelivery of the same command ID.
- Duplicate poll/lease renewal races across concurrent Agent requests.
- Lost ACK response and exact duplicate ACK.
- Lost result response and exact duplicate result; reject same command ID with a conflicting result fingerprint.
- Crash/fault injection before and after each transaction commit boundary.
- Credential revoke/rotate racing with poll, ACK and result.
- Restore an older snapshot containing an active credential after a later revocation; prove ingress remains blocked until revocation reconciliation.
- Restore older command/process-generation state; prove stale generations and uncertain commands are fenced.
- PostgreSQL 19 restore with schema, indexes, constraints, append-only triggers, ownership and required privileges verified—not only migration count and one table.

### Agent / host
- Durable journal survives process kill, OS reboot and power-loss simulation on supported filesystems.
- Disk full, journal corruption, schema upgrade interruption and permission failure fail closed.
- Crash at every journal/ACK/execute/result boundary.
- PID reuse and stale process-generation fencing; use stable process identity, not PID alone.
- Host clone/image first boot resets installation identity and secret material before network enrollment.
- Lost key, compromised VPS and replacement-host drills.
- Verify no command is automatically replayed when an external side effect may already have happened.

### Production operations
- Define and approve numeric RPO/RTO targets before selecting backup cadence and retention.
- Encrypt backups and test restoration of the encryption keys independently.
- Maintain off-host, access-separated and tamper-resistant copies.
- Add backup freshness/failure alerts and periodic restore drills.
- Record restore point, reconciliation evidence, operator approval and ingress re-enable event.
- Measure recovery time; do not publish an RPO/RTO until demonstrated by drills.

## 10. Audit findings and priorities

| Priority | Finding | Required disposition |
|---|---|---|
| Critical | Current command poll can strand a committed delivered command after response loss | Design and implement lease/replay semantics with stable command ID |
| Critical | No durable Agent command journal/process supervisor demonstrated | Implement and fault-test before enabling remote process control |
| Critical | Restoring stale DB state can resurrect revoked credentials or lose later security state | Mandatory fail-closed restore gate plus independent revocation reconciliation |
| High | Production backup schedule, off-host copies, encryption, retention and monitoring not evidenced | Establish and drill production backup/restore operations |
| High | Host private key, local journal and game process/data are outside PostgreSQL backup | Define separate host/secret/game-data recovery plan |
| High | No parent Installation lifecycle/host replacement workflow in v1 | Complete approved parent/child identity architecture before production recovery |
| Medium | Agent audit/idempotency/replay records have no explicit retention/archive policy | Approve policy before any cleanup or partitioning |
| Medium | CI restore check validates a disposable DB only | Extend tests to schema invariants, privileges and controlled rollback scenarios |

## 11. Scope and verification statement

This audit is based on source/configuration inspection of the named branch and related architecture documents. It did not execute tests, typecheck, build, CI, SQL, migrations, backup or restore; it did not access a live database, backup destination, VPS, Agent or game process.

No source code, SQL migration, test, CI configuration, deployment file, database or production resource was modified. This document records findings and acceptance criteria only.