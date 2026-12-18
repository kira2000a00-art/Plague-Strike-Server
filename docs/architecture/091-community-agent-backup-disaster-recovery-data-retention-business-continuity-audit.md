# Community Agent Backup, Disaster Recovery, Data Retention & Business Continuity Audit

**Audit:** 091  
**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Branch:** `fix/community-agent-owner-api`  
**Scope:** Community Agent PostgreSQL schema, maintenance allowlist/CLI, PostgreSQL backup script, CI backup/restore verification, API service configuration, and existing crash-recovery design.  
**Status:** source/configuration audit only. No live database, backup destination, VPS, restore target, or production schedule was accessed.

## 1. Executive assessment

**The current repository contains a PostgreSQL backup script and a useful disposable-CI restore check, but it does not establish a production-grade Community Agent disaster-recovery capability.**

Confirmed strengths:
- PostgreSQL custom-format dump is produced using `pg_dump`.
- Backup writes use a temporary file, restrictive umask, collision refusal and a per-destination lock directory.
- The script validates the archive with `pg_restore --list` and creates a SHA-256 sidecar.
- CI creates a disposable PostgreSQL 19 database, runs the backup script, verifies the checksum, restores into a second disposable database and checks migration/table availability.
- Maintenance cleanup is an explicit one-shot CLI with dry-run/apply modes and bounded batches.
- The maintenance allowlist intentionally preserves idempotency, replay-protection and audit records without an approved expiry policy.
- Agent credentials and pairing codes are stored as digests, so ordinary database backups do not contain their plaintext values.

Critical gaps:
- No repository evidence establishes scheduled production backups, off-host replication, backup encryption, immutable retention, access separation, restore-point objectives, or backup monitoring.
- No Community Agent-specific restore/runbook or tested recovery sequence was found.
- The backup script produces a local archive and checksum; it does not upload, encrypt, rotate, prune, or verify a remote copy.
- Community Agent commands, owner audit events, enrollment recovery records, pairing challenges, credentials, generation history and rate-limit buckets are not included in the current maintenance cleanup allowlist.
- The schema uses restrictive foreign keys and append-only protections; retention/deletion cannot safely be added as generic table cleanup.
- The API and Agent installation recovery requirements are not equivalent: restoring PostgreSQL does not restore the Agent's private key, plaintext credential, local command journal, child process state, or VPS files.
- Existing CI restore validation is not evidence that production backup scheduling, encryption, off-site copies, point-in-time recovery, or a full Agent disaster recovery has been tested.

**Decision:** backup tooling foundation exists; production DR and business continuity readiness are **not demonstrated**.

## 2. Evidence reviewed

- `scripts/backup-postgres.sh`
- `src/postgres-maintenance.ts`
- `src/maintenance.ts`
- `migrations/055_community_agent_control_plane.sql`
- `migrations/056_community_agent_fencing_and_rate_limits.sql`
- `migrations/068_community_agent_credential_lifecycle.sql`
- `migrations/069_community_agent_enrollment_recovery.sql`
- `.github/workflows/ci.yml`
- `ops/systemd/psz-api.service`
- `src/server.ts`
- `README.md`
- `docs/architecture/072-community-agent-migration-history-reconciliation.md`
- `docs/architecture/078-community-agent-durable-command-journal-crash-recovery-audit.md`

Not inspected / unavailable in this repository review:
- live PostgreSQL settings and replication topology;
- production backup scheduler and destination;
- object-storage configuration, encryption keys and retention lock;
- VPS snapshots, filesystem backups and provider recovery procedures;
- deployed Agent filesystem/journal implementation (the reviewed Go Agent is transport-only);
- actual production restore tests, RPO/RTO measurements and incident records.

## 3. Existing PostgreSQL backup mechanism

### 3.1 Confirmed script behavior

`scripts/backup-postgres.sh`:
1. Requires `DATABASE_URL` and `BACKUP_DIR`.
2. Requires `pg_dump` and `pg_restore`.
3. Sets `umask 077` and creates the destination directory.
4. Names output using a UTC timestamp: `psz-YYYYMMDDTHHMMSSZ.dump`.
5. Uses a `.partial` file and a lock directory to prevent concurrent writes to the same timestamp destination.
6. Refuses to overwrite an existing archive/checksum/temp file.
7. Runs `pg_dump --format=custom --no-owner --no-privileges`.
8. Checks archive readability using `pg_restore --list`.
9. Writes a SHA-256 checksum sidecar.
10. Renames temporary archive/checksum into final names.

These are good local artifact-integrity and interrupted-write safeguards.

### 3.2 What the script does not provide

The script does not:
- encrypt the dump;
- transfer it off the host;
- make the destination immutable or versioned;
- retain multiple backup generations according to a policy;
- prune old backups;
- create WAL archives or configure continuous archiving/PITR;
- verify checksum on a later scheduled run;
- perform a restore;
- compare restored data with expected business invariants;
- alert on missed or failed backups;
- document who can read, replace or delete backup files.

A SHA-256 sidecar detects accidental modification only when the checksum itself is trusted. If an attacker can replace both dump and checksum, the pair does not establish authenticity. Store a signed manifest or independently protected checksum/metadata when the threat model requires tamper evidence.

### 3.3 CI restore check

The current CI workflow uses PostgreSQL 19, executes the backup script against a disposable database, verifies the sidecar checksum, runs `pg_restore --list`, restores into a separate disposable database, and checks migration count plus a required table.

This is a valuable repeatable integration check. Its scope is a clean disposable CI database. It does not demonstrate:
- restoration of a production-sized database;
- point-in-time recovery to a selected timestamp;
- recovery from partial/corrupt/malicious archives;
- restoration of roles, secrets, external files or Agent host state;
- performance under production load;
- recovery time under a measured RTO;
- recovery from loss of the primary region/provider.

## 4. Community Agent data inventory and recovery value

| Data | Current persistence | Recovery importance | Retention concern |
|---|---|---|---|
| Pairing challenges | PostgreSQL, code digest, owner, expiry/consume/revoke | Pending enrollment state | Expired rows currently retained by Agent-specific cleanup absence |
| Community servers | PostgreSQL owner, revocation and latest telemetry | Server directory and owner association | Current state must be reconciled with actual VPS |
| Agent credentials | PostgreSQL token digest and lifecycle timestamps | Authentication/revocation state | Never restore a stale active credential without reconciliation |
| Enrollment requests | Immutable idempotency bindings and digests | Safe retry and identity linkage | Append-only/restrictive FK; no retention policy |
| Credential rotation requests | Immutable idempotency records | Retry correctness and credential history | No Agent-specific cleanup policy |
| Process generations | PostgreSQL generation history | Fencing and restart diagnosis | Historical evidence; no retention policy |
| Commands | PostgreSQL lifecycle, parameters, results and timestamps | Critical to avoid duplicate/incorrect execution | Nonterminal commands require special reconciliation |
| Server audit events | Append-only PostgreSQL records | Forensic evidence and owner action history | No approved retention/archive policy |
| Rate-limit buckets | PostgreSQL hashed scopes/action/windows | Abuse analysis | Old windows can accumulate; Agent table absent from cleanup allowlist |
| Agent private key / plaintext credential | Intended to remain on Agent host; current Agent transport module lacks durable vault | Required to authenticate installation | Not recoverable from PostgreSQL digest |
| Agent command journal | Proposed in audit 078, not implemented in reviewed Agent | Required to reconcile external side effects | Must be backed up separately once implemented |
| Game-server files/configuration/world data | Outside Backend PostgreSQL | Required to restore actual community game servers | VPS/provider-specific backup responsibility |

A database restore is therefore only one component of recovery. It cannot recreate the state of the Agent host or game-server instances.

## 5. Retention and cleanup findings

### 5.1 Current cleanup allowlist

`src/postgres-maintenance.ts` deliberately contains a conservative table allowlist. It removes selected expired service nonces, rate-limit buckets for other authentication subsystems, old identity-link challenges and old sessions. The comments explicitly state that idempotency, replay-protection and audit records without an approved expiry policy are intentionally retained.

The inspected allowlist does **not** include:
- `community_agent_pairing_challenges`;
- `community_agent_rate_limit_buckets`;
- `community_agent_enrollment_requests`;
- `community_agent_credential_rotation_requests`;
- `community_agent_process_generations`;
- `community_server_commands`;
- `community_server_audit_events`;
- `community_agent_credentials`;
- `community_servers`.

This is consistent with a conservative posture, but means Agent-related records can grow without a defined lifecycle/archival policy.

### 5.2 Maintenance scheduling

`src/maintenance.ts` requires an explicit `--dry-run` or `--apply` argument and performs a bounded one-shot run. The repository README states that production requires a trusted external scheduler. No scheduler definition or deployed schedule was verified in this audit.

Do not assume cleanup runs automatically merely because the CLI exists.

### 5.3 Retention policy must distinguish record classes

Do not apply one blanket TTL to all Agent tables.

Recommended policy classes to decide and document:
- **Security/audit evidence:** retain according to approved security, legal and privacy requirements; archive before any deletion.
- **Idempotency/replay bindings:** retain at least as long as retries/replay are accepted, with explicit protocol horizons and safe tombstone strategy.
- **Terminal commands:** archive after a defined support/forensic period; never delete nonterminal or execution-unknown commands as routine cleanup.
- **Expired pairing challenges:** retain a short investigation/retry grace period, then bounded deletion only after checking enrollment FK dependencies and audit needs.
- **Rate-limit buckets:** short bounded retention sufficient for abuse investigation; aggregate or archive if longer trend analysis is needed.
- **Process-generation history:** retain enough history for fencing, recovery and incident investigation; do not delete the current generation.
- **Credential records:** retain revocation/history metadata while ensuring secret digests are not exposed; delete only after dependent idempotency and audit references are safely handled.
- **Current community-server records:** owner deletion/decommissioning must be a distinct lifecycle, not generic TTL cleanup.

No numeric retention period is approved by this audit. Choose values only after privacy/legal, support, storage and threat-model review.

## 6. Recovery hazards and invariants

### 6.1 Restoring an older database snapshot can roll back security state

A stale restore may:
- resurrect a credential that had been revoked after the backup;
- erase a later credential rotation;
- make a consumed/revoked pairing challenge appear usable again;
- roll back owner revocation of a community server;
- lose later command transitions or audit events;
- roll back process-generation fencing and heartbeat sequence;
- restore old rate-limit counters and permit a fresh abuse window.

Therefore, restoring a database snapshot must not immediately re-enable Agent traffic.

**Mandatory recovery gate:** keep Community Agent ingress disabled or reject all Agent credentials until post-restore reconciliation has completed. Reconcile credential revocation/rotation, server revocation, challenge consumption/revocation, installation identity/key state, process generations, and all commands that were nonterminal at the recovery point. If authoritative post-backup security state cannot be proven, revoke/re-enroll affected Agent identities rather than silently trusting the restored snapshot.

### 6.2 Command side effects are external to PostgreSQL

The database transaction cannot atomically commit with an operating-system process action on a community VPS. A backup may contain `accepted` or `running` while the actual server has already started/stopped, or the reverse.

On restore:
- do not automatically requeue commands;
- do not infer execution from status alone;
- mark ambiguous in-flight operations as execution-unknown in a controlled reconciliation process;
- inspect actual child process identity and desired state through the Agent supervisor;
- retry only as a new explicitly authorized operation after the previous outcome is reconciled.

This is consistent with the crash-recovery constraints in audit 078. The reviewed Agent package still lacks the durable journal/supervisor needed to complete this recovery safely.

### 6.3 Credential recovery is asymmetric

The Backend stores only a digest of the Agent credential. A database backup cannot recover the plaintext token. Likewise, a public-key registration record cannot reconstruct a private key.

If the Agent host loses its credential/private key:
- do not attempt to derive it from PostgreSQL;
- use a defined owner-authorized revoke and re-pair/re-enrollment flow;
- preserve old credential revocation evidence;
- ensure a cloned image cannot reuse the original installation identity.

If the database is restored but the Agent host is intact, the local credential may be newer than the restored Backend state. Keep the Agent blocked until identity and credential state are reconciled; never repeatedly submit a token in the hope that the database accepts it.

### 6.4 Migration history is part of recoverability

Audit 072/083 identifies unresolved cross-branch migration history around versions 057–066 and provisional numbering for later migrations. The migration runner refuses unknown versions and validates migration names/checksums.

A restore procedure must:
- identify the exact schema version and migration ledger in the backup;
- use a release whose migration files match the recorded ledger;
- preserve historical migration SQL and checksums;
- test upgrade from representative restored snapshots in disposable PostgreSQL 19 databases;
- never “fix” a mismatch by editing an already-applied migration or manually deleting ledger rows.

## 7. Required backup architecture

Use a layered model rather than treating one `pg_dump` file as the whole disaster-recovery plan.

### Layer A — PostgreSQL logical backup
- Keep the existing custom-format dump as a portable logical backup.
- Run on a documented schedule through a trusted external scheduler.
- Record backup start/end, database identity, PostgreSQL major version, schema/migration version, archive size and SHA-256.
- Encrypt before off-host transfer; keep encryption keys separate from the backup destination.
- Transfer to a separate failure domain/provider or independently administered storage.
- Apply immutable/versioned retention where feasible.
- Alert on missed schedule, nonzero exit, checksum mismatch, unexpected size change and transfer failure.

### Layer B — Point-in-time recovery
For a production database requiring low data-loss windows, evaluate PostgreSQL base backups plus continuous WAL archiving/PITR. Define and test:
- WAL archive command and destination;
- archive timeout and monitoring;
- base-backup cadence;
- WAL retention and capacity alarms;
- recovery target time selection;
- restore of base backup plus WAL to an isolated instance.

Logical dumps alone do not provide continuous point-in-time recovery between dump timestamps.

### Layer C — Agent and VPS state
Once the Agent is implemented:
- back up protected Agent configuration and local durable command journal;
- protect installation identity/private key using host-appropriate secret storage, not a plain image or generic archive;
- define whether identity keys are exportable at all; prefer re-enrollment when key loss is safer than key restoration;
- back up game-server configuration, binaries/content manifests and user-owned data according to owner policy;
- ensure image/snapshot cloning resets identity and credentials before first boot;
- test recovery onto a fresh VPS, not only in-place restart.

### Layer D — Documentation and evidence
Maintain:
- inventory of backup jobs and destinations;
- encryption/key ownership and recovery custody;
- backup verification records;
- restore exercise reports;
- RPO/RTO targets and measured results;
- operator access/change logs;
- incident escalation contacts and provider-specific recovery links.

## 8. Proposed RPO/RTO framework

The repository provides no approved RPO/RTO targets. They must be selected based on service criticality, operating cost and acceptable loss.

Define separately:
- **RPO:** maximum acceptable loss of committed Backend state.
- **RTO:** maximum acceptable time to restore service.
- **Agent control-plane RTO:** time until safe Agent authentication and command processing resume.
- **Community game-server RTO:** time to restore each owner-managed VPS and its game-server data; this may be outside the Backend operator's responsibility.

Do not advertise numerical guarantees until repeated restore drills demonstrate them under realistic database size, network and provider conditions.

## 9. Disaster recovery runbook — required sequence

1. **Declare incident and freeze risky actions.** Stop owner command issuance and disable Community Agent ingress or enforce a recovery maintenance gate. Preserve logs and record the incident start time.
2. **Identify recovery point.** Select a verified backup and, if configured, the required WAL range. Verify archive checksum/signature and encryption-key availability.
3. **Restore in isolation.** Restore into a clean PostgreSQL 19 instance using a compatible PostgreSQL toolchain. Do not overwrite the current production database as the first recovery attempt.
4. **Validate schema and ledger.** Check migration version/name/checksum, required constraints/indexes/triggers, row counts and critical referential integrity.
5. **Reconcile security state.** Confirm revocations, rotations, server revocations, pairing challenge states and installation identities. If post-backup events are unavailable, force re-enrollment where safe.
6. **Reconcile commands.** Enumerate queued/delivered/accepted/running and other nonterminal states. Compare with Agent journals and actual process state. Preserve uncertainty; never bulk-requeue.
7. **Recover Agent hosts.** Restore/rebuild each host, verify installation identity and protected credentials, reset cloned identities, and confirm child process ownership/state.
8. **Validate read-only first.** Check owner visibility, server inventory, heartbeat ingestion, authentication rejection of revoked credentials and command queue inspection without executing destructive operations.
9. **Canary re-enable.** Enable one controlled Agent/owner scope, observe heartbeat and safe status-refresh behavior, then expand gradually.
10. **Close incident.** Record data-loss window, restored backup ID, missing events, affected identities/servers/commands, recovery duration, decisions and follow-up work.

Any step that cannot establish identity or command outcome must fail closed and require explicit owner/operator reconciliation.

## 10. Required recovery tests

### Backup artifact tests
- interrupted `pg_dump` leaves no final-looking partial archive;
- destination collision and concurrent invocation are safely rejected;
- checksum mismatch is detected;
- corrupted/truncated archive is rejected;
- encrypted backup can be decrypted only by authorized recovery role;
- remote copy exists in a separate failure domain and is immutable for its retention period;
- expired backup deletion follows policy and is auditable.

### PostgreSQL restore tests
- clean restore into PostgreSQL 19;
- restore of representative historical migration ledgers;
- schema objects, triggers, indexes, constraints and ownership/privileges validated;
- row-count and domain-invariant checks;
- point-in-time restore before/after credential revoke and command completion;
- restore after WAL archive gap or missing segment fails with clear diagnostic;
- production-scale restore time measured.

### Community Agent recovery tests
- revoked credential remains rejected after recovery reconciliation;
- stale snapshot cannot silently reactivate a rotated/revoked credential;
- consumed/revoked pairing challenge cannot be replayed;
- Agent with intact host credential and restored Backend is safely reconciled;
- Agent with lost host credential is re-paired, not “recovered” from a digest;
- clone boot cannot reuse installation identity;
- in-flight commands are reconciled against durable journal and actual process state;
- no ambiguous command is automatically executed twice;
- server revocation and audit evidence survive the recovery plan.

### Business continuity exercises
- primary DB unavailable;
- primary VPS/host lost;
- backup destination unavailable;
- encryption key unavailable;
- region/provider outage;
- Agent host disk loss;
- accidental stale snapshot restore;
- restore operator unavailable / credential custody handoff.

## 11. Findings and severity

| ID | Severity | Finding |
|---|---|---|
| DR-091-01 | Critical | No production backup schedule, off-host copy, encryption, immutable retention or monitoring is established by reviewed repository evidence. |
| DR-091-02 | Critical | No tested Community Agent restore/reconciliation procedure prevents stale database snapshots from resurrecting revoked credentials or replaying ambiguous commands. |
| DR-091-03 | High | The backup script creates a local dump and checksum only; it does not encrypt, transfer, retain, prune, restore or alert. |
| DR-091-04 | High | Agent private credentials and future local command journal are outside PostgreSQL backup; current reviewed Agent transport does not implement durable recovery storage. |
| DR-091-05 | High | Community Agent tables are absent from the maintenance cleanup allowlist; data retention/archive policy is undefined. |
| DR-091-06 | High | Migration ledger reconciliation remains a prerequisite for reliable restore/upgrade across historical branches. |
| DR-091-07 | Medium | CI verifies logical backup/restore on a disposable PostgreSQL 19 database, but does not test production-scale restore, PITR, external state or measured RPO/RTO. |
| DR-091-08 | Medium | Maintenance is a one-shot CLI; an external scheduler is required and its production configuration was not verified. |
| DR-091-09 | Medium | No repository-backed incident runbook, backup custody procedure or restore exercise report was found. |

## 12. Scope and verification limits

- Source/configuration review only.
- No code or SQL migration was changed.
- No production or shared database was queried or modified.
- No backup archive was created or restored during this audit.
- No test, typecheck, build, CI, deployment, VPS or provider recovery operation was run.
- No production scheduler, object storage, encryption key store, WAL archive or backup destination was inspected.
- Findings describe reviewed repository evidence; external infrastructure may provide additional controls, but they remain unverified.

## Final decision

**Community Agent disaster-recovery readiness is not demonstrated.** The existing backup script and CI restore check are useful foundations, but before production the project needs scheduled encrypted off-host backups, verified retention and monitoring, a tested PostgreSQL 19 restore/PITR plan, migration-ledger compatibility, Agent-host/journal recovery, and a fail-closed reconciliation process for credentials and in-flight commands.

Do not enable automatic command replay after database restore. Recovery must reconcile external process reality and credential revocation state before Agent ingress is re-enabled.
