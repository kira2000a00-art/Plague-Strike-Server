# Community Agent PostgreSQL 19 Schema & Migration Architecture Reconciliation Audit

**Status:** Source-backed schema audit and target migration plan; no SQL migration approved or implemented.  
**Backend branch:** fix/community-agent-owner-api.  
**Related audits:** 069, 071, 072, 076, 077, 079, 080, 081, 082.  
**Database:** PostgreSQL 19 is the project target. No database connection or ledger inspection was performed.  
**Execution boundary:** no SQL, runtime code, schema, test, CI, deployment or production database was changed. No tests or migrations were run.

## 1. Executive conclusion

The current PostgreSQL schema implements a one-Agent-credential-per-community-server model. It does not represent the approved target topology: **one logical Agent installation manages multiple independently managed Community Server instances.**

The existing command, process-generation and per-server audit data should remain child-server scoped. Identity, credential, key, enrollment and installation lifecycle data must move to an installation-parent boundary.

The safest direction is an additive expand/backfill/validate/cutover/contract sequence. Do not drop or repurpose existing community_server_id relationships before migration history, backfill, legacy credential compatibility, DPoP enrollment, ownership constraints, rollback and mixed-version behavior are proven.

No migration number is assigned by this audit. Existing gaps and cross-branch collisions make selecting a new version unsafe without ledger evidence.

## 2. Source evidence and migration inventory

Reviewed:
- migrations/055_community_agent_control_plane.sql
- migrations/056_community_agent_fencing_and_rate_limits.sql
- migrations/067_community_agent_owner_command_rate_limit.sql
- migrations/068_community_agent_credential_lifecycle.sql
- migrations/069_community_agent_enrollment_recovery.sql
- src/migration-runner.ts
- src/migrate.ts
- src/postgres-community-agent-store.ts
- architecture audits 069, 071, 072 and 082.

### 2.1 Migration-number correction

The current branch file migrations/054_player_inventory_transition_cardinality.sql is a player-inventory migration, not a Community Agent schema migration.

The Community Agent schema in the inspected branch starts at:
- 055 — initial Community Agent control plane;
- 056 — process-generation fencing and rate-limit buckets;
- 067 — owner-command rate-limit action;
- 068 — credential lifecycle and rotation idempotency;
- 069 — enrollment recovery idempotency.

The 059–066 range is absent from the reviewed branch. The older feature branch has 057 and 058; 057 is the same logical owner-command rate-limit constraint change later represented by 067, while 058 contains a delivery-lease schema not present in the current branch.

This is a branch inventory only. It does not establish what any deployed database has applied.

### 2.2 Exact migration-history blockers

The migration runner:
- reads public.schema_migrations;
- rejects any applied version absent from the checked-out migration set;
- rejects duplicate migration versions;
- compares migration filename and SHA-256 SQL checksum;
- validates the complete applied history before applying pending migrations;
- applies each pending migration transactionally under a PostgreSQL advisory lock.

Consequences:
- A database with historical version 057 or 058 cannot safely be migrated from a branch that omits those exact versions.
- Version 067 does not automatically satisfy a ledger entry for 057.
- A semantically equivalent SQL file under a different version is not interchangeable to this runner.
- Editing a migration already recorded in a ledger causes a checksum/name mismatch and blocks migration.
- The 068/069 comments explicitly mark their numbering provisional pending cross-branch reconciliation.

**Required before new migration work:** obtain read-only schema_migrations snapshots for every supported environment and reconcile exact version/name/checksum tuples. No such database snapshots were obtained in this audit.

## 3. Current schema: verified identity and ownership boundaries

### 3.1 community_servers

Migration 055 defines one row per owner-visible managed server instance. It contains:
- community_server_id primary key;
- owner_account_id;
- display name and creation/revocation timestamps;
- last-seen and Agent version;
- protocol version;
- current process generation and heartbeat sequence;
- process state, build, map, mode, player count and resource telemetry.

The row is both the server instance and the current Agent identity boundary. The latter coupling is the topology limitation.

### 3.2 community_agent_credentials

Current columns include:
- credential_id primary key;
- non-null community_server_id foreign key to community_servers;
- unique token digest;
- created, last-used and revoked timestamps.

A partial unique index permits at most one active credential per community_server_id, not per installation. Authentication therefore resolves the credential directly to one child server.

### 3.3 Pairing and enrollment

community_agent_pairing_challenges stores:
- challenge ID and code digest;
- owner account ID;
- server label;
- created, expiry, consumed and revoked timestamps.

Enrollment currently consumes a pairing challenge to create one community_servers row and one credential.

Migration 069 adds community_agent_enrollment_requests, whose durable idempotency record binds:
- idempotency key;
- unique challenge;
- code digest;
- token digest;
- unique community server ID;
- unique credential ID.

Its foreign keys bind the enrollment result back to the existing challenge and server-scoped credential. An append-only trigger protects the recovery binding.

### 3.4 Credential rotation

Migration 068 creates community_agent_credential_rotation_requests with a primary key of (community_server_id, idempotency_key). The replacement credential and rotation request are therefore server-scoped.

In the target topology, credential rotation and revocation are installation-level operations. Server lifecycle commands remain child-server scoped.

### 3.5 Child-server data that should remain child-scoped

Migration 055/056 define:
- community_server_commands;
- community_agent_process_generations;
- community_server_audit_events;
- per-server heartbeat/process-generation fields;
- per-server command idempotency and active lifecycle-command uniqueness.

These records describe an individual game-server instance and should remain keyed to community_server_id. Do not move command queues or process generations to the installation parent merely because the Agent process is shared.

## 4. Target relational model

Names below are logical proposals, not approved SQL identifiers.

### 4.1 Installation parent

community_agent_installations should represent one logical Agent installation and contain:
- installation_id UUID primary key;
- owner_account_id derived from the pairing challenge;
- mutable human-readable installation/host label;
- lifecycle state (active, revoked, recovery-required or equivalent);
- identity/protocol version;
- created, last-seen and revoked timestamps;
- installation-level process/boot generation or lease metadata if one-active-process fencing is adopted.

Do not use hostname, IP, MAC, CPU serial, disk serial or cloud metadata as cryptographic identity. Such values may be mutable display/diagnostic metadata only.

### 4.2 Installation keys

Represent the public-key lifecycle explicitly:
- installation ID;
- key ID;
- public JWK or canonical public-key representation;
- RFC 7638 thumbprint;
- algorithm/profile version;
- creation, activation, retirement/revocation timestamps;
- lifecycle status.

Private key material must never be stored in PostgreSQL. It remains on the Agent host in protected storage.

A separate key-history table is preferable if key rotation history and overlap are required. Do not store multiple active keys without explicit cutover semantics.

### 4.3 Installation credentials

Credentials should reference the installation parent, not one child server:
- credential ID;
- installation ID;
- token digest only;
- key thumbprint binding;
- creation, last-used, expiry and revocation timestamps;
- credential version/status.

Enforce at most one active credential per installation unless a documented rotation overlap policy requires a bounded dual-active period. Model that transition explicitly rather than weakening uniqueness without a lifecycle invariant.

### 4.4 Child server attachment

Each community_servers row remains one independently configured game-server instance and references one installation.

The attachment must be owner-consistent at the database boundary. A foreign key on installation ID alone does not prove that community_servers.owner_account_id matches the installation owner.

Recommended invariant:
- installation has a unique key suitable for (installation_id, owner_account_id);
- child server carries installation_id and its existing owner_account_id;
- composite foreign key references the installation's matching (installation_id, owner_account_id) pair.

Exact SQL depends on account schema and existing constraints; inspect those before implementation. Do not rely only on application-level checks for cross-owner attachment prevention.

### 4.5 Enrollment idempotency

Enrollment recovery must bind the logical operation to:
- challenge ID and code digest;
- installation ID;
- idempotency key;
- public-key thumbprint;
- client-generated credential digest or the explicitly chosen credential issuance model;
- protocol version and immutable request fingerprint.

A consumed challenge must not create a second installation under another idempotency key. Exact retries return original identifiers; changed identity or request binding conflicts.

### 4.6 Rotation idempotency

Change the logical key from (community_server_id, idempotency_key) to an installation-scoped key. Preserve exact historical rows and checksums. Do not rewrite migration 068 after it has been applied anywhere.

### 4.7 Replay protection

DPoP replay state needs an authoritative shared atomic uniqueness boundary for (key_thumbprint, jti) across Backend replicas.

PostgreSQL can provide a unique claim/ledger baseline. The design still needs:
- proof freshness and future-skew policy;
- replay-record retention derived from the accepted proof window;
- bounded cleanup;
- transaction behavior if the operation fails after the proof claim;
- fail-closed behavior during database uncertainty.

Do not treat the DPoP nonce as a one-time row that must be consumed. Audit 081 records that RFC 9449 permits nonce reuse within the accepted validity window. The unique replay key is jti bound to the key thumbprint.

A Redis alternative requires explicit persistence, eviction, replication, failover and split-brain guarantees before it can replace PostgreSQL as the authoritative replay boundary.

## 5. Ownership and lifecycle invariants

The database and transaction design must enforce:

1. One installation has exactly one owner account at a time.
2. An attached child server has the same owner as its installation.
3. One child server is attached to at most one active installation.
4. An installation credential authenticates the installation, not arbitrary child IDs.
5. Every child heartbeat, poll, ACK and result checks the attachment relation.
6. Installation revocation fences all child operations.
7. Child-server revocation disables only that child unless an explicit owner action revokes the installation.
8. Credential/key rotation is installation-scoped and audited.
9. Commands, process generations and server audit events remain child-scoped.
10. Installation-level lifecycle and key events have an installation-level audit trail.
11. Agent-provided owner IDs never establish ownership.
12. A cloned disk must not silently create two accepted active processes with the same software identity; without provider/hardware attestation, physical VPS uniqueness cannot be proven.

Owner transfer, account deletion, installation recovery, clone reset and multiple-Agent-process policy still require explicit lifecycle rules before constraints are finalized.

## 6. Expand/backfill/validate/cutover/contract strategy

### Phase A — history freeze and evidence

- Preserve exact SQL files and blob SHAs for every branch/release.
- Obtain read-only migration ledger snapshots from every supported environment.
- Reconcile 057 versus 067 and determine whether 058 was applied anywhere.
- Resolve 059–066 gaps and confirm 068/069 checksums.
- Establish canonical migration history without rewriting applied files.

No schema migration should begin before this phase is complete.

### Phase B — additive expand

After history is reconciled:
- introduce installation parent and key lifecycle structures;
- add nullable installation linkage to existing child servers;
- add installation linkage to credentials without dropping the old server relation;
- add indexes and uniqueness/FK constraints in a staged, validated manner;
- add installation-level enrollment and rotation idempotency structures;
- add DPoP replay storage if PostgreSQL is selected.

Do not add NOT NULL or drop old columns in the first expansion unless backfill has already been proven complete on representative data.

### Phase C — deterministic backfill

Compatibility mapping proposal:
- create one installation parent for each existing community_servers row;
- use existing owner_account_id as installation owner;
- attach that existing server row to its generated installation;
- associate every historical credential for that server with the same generated installation, preserving revoked status and timestamps;
- do not merge existing server records into one installation automatically.

This preserves current one-server-per-Agent deployment semantics while making the new parent/child model representable. Owners can subsequently create or attach additional child servers through explicit owner-authorized operations.

Backfill must be deterministic and restartable. Use stable mapping records or a transactionally recorded migration mapping so retries cannot create duplicate installation parents. Generate UUIDs in a controlled way and preserve a traceable mapping from old server/credential rows to new installation/key/credential rows.

**Important limitation:** existing v1 bearer credentials have no DPoP public key. A migration cannot manufacture proof-of-possession keys. Existing Agents must remain on a separately controlled legacy path until explicit v2 re-enrollment/key binding. Do not mark a legacy credential as DPoP-bound without proof of possession.

### Phase D — validate

Before cutover, verify:
- every existing community server has exactly one installation parent;
- owner IDs match across parent and child;
- every retained credential maps to the intended installation;
- no duplicate active installation credentials exist outside the documented rotation policy;
- all enrollment/rotation idempotency records remain recoverable;
- all command, process-generation and audit foreign keys remain intact;
- no child server is attached to multiple installations;
- no orphaned credentials, commands, generations or audit events exist;
- historical migration ledgers and checksums match the canonical branch.

Run this against clean PostgreSQL 19 and representative historical snapshots in disposable isolated databases only.

### Phase E — cutover

- Deploy Backend support for both legacy v1 and new installation-scoped v2 under an explicit compatibility policy.
- Require DPoP for v2; never downgrade v2 credentials to Bearer.
- Route child operations through installation authentication plus explicit child attachment authorization.
- Move owner credential management to installation scope.
- Enable new owner flow: pair installation first, create/manage child server instances separately.
- Monitor legacy/v2 adoption and cross-scope authorization failures.

Do not switch the Agent release before Backend supports the exact protocol and Go Agent durable journal/recovery gates are met.

### Phase F — contract

Only after all supported Agents and environments have migrated:
- make installation linkage mandatory;
- retire legacy v1 credential handling according to an approved deprecation window;
- remove old server-scoped credential foreign keys/indexes and obsolete idempotency structures only after proving no runtime path depends on them;
- preserve historical audit and migration evidence;
- retain rollback capability until the cutover acceptance window closes.

A destructive contract migration must be a separate reviewed change, not bundled into the initial expand migration.

## 7. Locking, concurrency and index design requirements

Preserve the established lock-order principle from audit 076: parent server/installation first, then credential/key, then command rows, followed by audit insertion. The exact v2 lock graph must be re-derived because installation now becomes the shared parent across multiple children.

Before implementation, specify:
- installation → key/credential → child server → command ordering;
- attach/detach versus poll/heartbeat/ACK/result races;
- installation revoke/rotate versus all child operations;
- key rotation overlap and stale-key fencing;
- multi-child Agent concurrency without unnecessarily serializing independent child commands;
- bounded DPoP replay insert/cleanup contention;
- deadlock/serialization retry behavior and transaction timeouts.

Do not hold one installation-wide lock for the entire lifetime of every child operation if row-level child independence can be retained. Use parent locking only where needed to serialize attachment or credential lifecycle transitions, and prove the resulting lock graph with deterministic multi-connection PostgreSQL tests.

Index requirements should follow measured query paths:
- installation owner listing and lifecycle lookup;
- active credential by installation;
- child servers by installation and owner;
- key thumbprint lookup;
- enrollment idempotency lookup;
- installation-scoped rotation idempotency;
- DPoP replay uniqueness and expiry cleanup;
- child command poll and process-generation lookup.

Avoid speculative indexes before query plans and representative cardinality are known.

## 8. Rate limits and audit model

Current rate-limit buckets use scope types account, client and credential, and a constrained action enum. Target v2 likely needs installation-level rate-limit scope and installation-specific actions, but this must be designed explicitly:
- define whether a limit applies per installation, credential, child server, account or client;
- prevent multiple credentials/children from multiplying an installation-wide limit;
- retain account-level limits for owner operations;
- ensure replay-proof failures and invalid credentials cannot create unbounded cardinality;
- add bounded cleanup and operational metrics.

Keep community_server_audit_events child-scoped for server lifecycle/command events. Add a separate installation audit stream or a carefully typed common audit model for enrollment, key rotation, credential revoke, installation revoke, child attach/detach, recovery and clone conflict. Do not overload nullable community_server_id without a clear integrity and retention model.

Append-only protections must cover new security audit records. Verify trigger behavior and runtime DB role privileges for all new tables before deployment.

## 9. Delivery lease decision remains separate

Migration 058 from the older feature branch adds command delivery leases and attempts. It is absent from the current owner API branch.

Do not bundle delivery lease restoration into the installation topology migration. Decide it as a separate command-delivery feature with:
- complete transition coverage;
- lease clearing on every transition away from delivered;
- expiry/restart reconciliation;
- at-least-once semantics;
- durable Agent journal;
- tests for lost poll response, redelivery and generation fencing.

If a target database has migration 058 in its ledger, preserve its exact SQL and reconcile matching Store behavior before any migration run. If no supported ledger has 058, do not import it automatically merely because it exists on an old branch.

## 10. Required PostgreSQL 19 verification matrix

### Migration history
- clean database applies canonical history;
- historical ledger with 057;
- historical ledger with 058;
- ledger with 067/068/069;
- exact filename/checksum validation;
- unknown version fails closed;
- checksum drift fails before any pending migration executes;
- interrupted transaction can be retried safely.

### Backfill
- zero, one and many child servers per future installation;
- legacy one-server-per-installation mapping;
- active and revoked credentials;
- consumed, expired and revoked pairing challenges;
- existing enrollment and rotation idempotency rows;
- process-generation and command history preservation;
- audit foreign-key preservation;
- restartable backfill without duplicate parent rows.

### Integrity and authorization
- cross-owner child attachment rejected by database constraint;
- duplicate child attachment rejected;
- credential for installation A cannot act on installation B or unattached child;
- revoked installation fences every child;
- child revoke does not unintentionally revoke sibling children;
- concurrent attach/detach versus command operations;
- credential/key rotation versus heartbeat/poll/ACK/result;
- DPoP replay uniqueness across two Backend connections/replicas.

### Reliability and operations
- PostgreSQL 19 integration tests on disposable schemas;
- query-plan checks for installation and child lookup;
- lock/deadlock tests with separate connections and barriers;
- migration runtime and lock duration under representative data volume;
- backup/restore retains installation/key/credential relationships and audit history;
- runtime role has only required privileges;
- migration user and application runtime roles remain separate.

## 11. Decisions still open — do not invent values

These items must be decided before SQL or route implementation:
1. Canonical migration ledger set and whether any supported database has 057/058 applied.
2. Exact new migration numbering after reconciliation.
3. Whether one installation may have multiple simultaneously active Agent processes; recommended target is one active process generation with explicit fencing.
4. Credential rotation overlap policy and whether multiple active keys are allowed during cutover.
5. Owner transfer and account deletion behavior for installations and children.
6. Child detach semantics when commands are queued, delivered, accepted or running.
7. Installation-level audit schema and retention.
8. DPoP replay retention window and cleanup strategy based on the approved proof freshness policy.
9. Legacy v1 deprecation window and explicit re-enrollment/key-binding flow.
10. Whether rate-limit buckets move to installation scope or retain credential plus installation aggregate limits.
11. Whether installation public keys are stored in a separate history table or on the installation row.
12. Exact dual-deploy and rollback procedure for mixed Backend/Agent versions.

## 12. Release recommendation

**Schema implementation is not yet authorized by the evidence in this audit.**

Recommended next order:
1. reconcile migration ledgers and exact branch history;
2. approve installation/child ownership and lifecycle invariants;
3. freeze v2 identity/key/credential schemas and API contract;
4. specify deterministic legacy backfill and compatibility behavior;
5. author additive SQL migrations on the existing working branch;
6. run clean and historical PostgreSQL 19 migration tests;
7. implement Backend and Agent protocol changes in separately reviewable modules;
8. complete multi-replica, crash-recovery and rollback tests before production rollout.

No database was contacted. No migrations were authored or applied. No tests, builds or CI runs were executed by this audit. No Server Manager compatibility was verified.

## 13. References

- docs/architecture/069-community-agent-installation-identity.md
- docs/architecture/071-community-agent-multi-server-schema-impact.md
- docs/architecture/072-community-agent-migration-history-reconciliation.md
- docs/architecture/076-community-agent-postgres-concurrency-audit.md
- docs/architecture/079-community-agent-installation-identity-secure-storage-recovery-audit.md
- docs/architecture/080-community-agent-v2-enrollment-dpop-proof-of-possession-design.md
- docs/architecture/081-community-agent-dpop-cryptographic-conformance-replay-protection-audit.md
- docs/architecture/082-community-agent-backend-agent-protocol-contract-audit.md
