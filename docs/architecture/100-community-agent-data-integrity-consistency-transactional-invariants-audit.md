# Community Agent Data Integrity, Consistency & Transactional Invariants Audit

**Audit:** 100  
**Repository:** kira2000a00-art/Plague-Strike-Server  
**Branch:** fix/community-agent-owner-api  
**Status:** source-backed PostgreSQL and transaction audit; target invariants and verification gates.  
**Related audits:** 071–078, 083–088, 091–096, 098–099.  
**Scope:** relational integrity, ownership boundaries, enrollment, credential lifecycle, process generations, command journal, idempotency, concurrency, transaction atomicity, installation/child consistency, recovery and migration safety.

> This is a repository source review. It is not a live database inspection, migration rehearsal, concurrency run, property-based test, fault-injection test or production certification. Existing tests are inspected as source; they are not executed by this audit.

## 1. Executive result

The current v1 Community Agent persistence layer has meaningful integrity controls:
- PostgreSQL foreign keys with RESTRICT semantics for important Agent, credential, command, generation, audit and enrollment-recovery relationships;
- unique constraints/indexes for credential token digests, one active credential per child server, command idempotency per child, one active lifecycle command per child, and one-time enrollment bindings;
- CHECK constraints for bounded identifiers, states, counters, JSON object shape, telemetry ranges and digest lengths;
- transactional enrollment, heartbeat generation updates, command delivery/ACK/result transitions, credential rotation/revocation and owner command creation;
- server-row locking and post-lock credential rechecks to serialize child operations against credential revocation;
- idempotency records and append-only audit/recovery ledgers.

These controls establish several useful **child-server-level** invariants in the current v1 schema. They do not yet establish the approved target topology of one cryptographically identified VPS installation owning N independent child servers. There is no parent installation record or parent-child relation in the reviewed schema. As a result, installation-wide uniqueness, lifecycle, revocation, attachment, transfer and consistency cannot currently be enforced transactionally.

**Overall assessment: PARTIAL.** Existing v1 child-scoped integrity is materially stronger than an unconstrained CRUD model, but the parent installation model, migration-history reconciliation, database role boundaries and several cross-table/state-machine invariants remain release gates. No claim is made that all invariants have been verified against a running PostgreSQL instance.

## 2. Evidence and classification

Reviewed on the named branch:
- `src/postgres-community-agent-store.ts`
- `src/community-agent-http-handler.ts` and `src/community-server-owner-http-handler.ts`
- `migrations/055_community_agent_control_plane.sql`
- `migrations/056_community_agent_fencing_and_rate_limits.sql`
- `migrations/067_community_agent_owner_command_rate_limit.sql`
- `migrations/068_community_agent_credential_lifecycle.sql`
- `migrations/069_community_agent_enrollment_recovery.sql`
- `src/postgres-community-agent-owner.test.ts`
- `src/community-agent-http-handler.test.ts`
- prior architecture findings on migration reconciliation, concurrency, idempotency, credential races, recovery and backup.

Evidence labels:
- **Implemented in source/schema:** directly visible in the reviewed branch.
- **Test defined:** a test case exists in source; this audit did not execute it.
- **Target invariant:** required future behavior, not implemented evidence.
- **Unverified:** requires database, deployment, role or runtime evidence unavailable to a source review.

## 3. Current relational integrity

### 3.1 Child server as the current root

The current schema centers on `community_servers`. Credentials, commands, process-generation history and audit events refer directly to a `community_server_id`. The owner identity is stored on the child row as `owner_account_id`.

This supports a child-scoped authorization model. It is not the approved parent-installation model: the reviewed schema has no `community_agent_installations` parent table and no installation foreign key on child servers.

### 3.2 Constraints observed

The reviewed migrations establish, among other controls:
- credential token digest is unique and exactly 32 bytes;
- each credential references an existing child server with ON DELETE RESTRICT;
- a partial unique index permits at most one non-revoked credential per child;
- command idempotency key is unique within a child server;
- command operation and status are constrained to known values;
- command parameters must be a JSON object;
- command expiry must be later than creation;
- a partial unique index permits at most one active lifecycle command per child for the defined lifecycle operations;
- process-generation history is keyed by (child server, generation), with non-negative sequence and retirement-time checks;
- audit events reference child servers and optional commands using RESTRICT semantics;
- enrollment recovery records bind one idempotency key, one challenge, one child server and one credential, with unique bindings and composite foreign keys;
- audit and enrollment-recovery ledgers reject UPDATE, DELETE and TRUNCATE through triggers.

These constraints provide strong defense in depth, but they do not by themselves prove every semantic invariant. For example, a foreign key from a command to a child does not prove that the command actor was the owner at the time of creation; that remains a transactional authorization check plus immutable audit evidence.

### 3.3 Integrity gaps to resolve

The reviewed source does not establish all of the following at the database boundary:
- a composite owner/installation invariant joining parent installation, owner and child;
- exactly one active parent installation for each attached child;
- a unique installation public-key thumbprint and installation identity lifecycle;
- a database-enforced relationship between the owner recorded on a command and the owner of its child at command creation;
- a complete CHECK/trigger constraint for every legal command status transition;
- a complete invariant tying command terminal status to all required timestamps/result fields;
- an installation-level revocation/disable state checked by every child operation;
- installation transfer/detachment history and cross-generation fencing.

Do not treat absence of a database CHECK as proof that the application currently violates the rule. It means the rule is not independently enforced by the inspected schema and needs explicit application/test or database-level coverage.

## 4. Enrollment transaction

### 4.1 Implemented transaction boundary

`redeemPairingChallenge` runs one PostgreSQL transaction and:
1. obtains a transaction-scoped advisory lock derived from the enrollment idempotency key;
2. checks an existing enrollment binding;
3. if a prior binding exists, compares challenge-code and credential-token digests and reports existing, conflict or superseded;
4. otherwise selects a valid, unconsumed, unrevoked and unexpired challenge FOR UPDATE;
5. creates the child server using the challenge's owner account and label;
6. creates the credential bound to that child;
7. consumes the challenge with a guarded UPDATE and checks exactly one row changed;
8. inserts the immutable enrollment recovery binding;
9. inserts the enrollment audit event;
10. commits.

This is a sound atomic shape: child creation, credential creation, challenge consumption, idempotency binding and audit insertion succeed or roll back together, subject to PostgreSQL transaction semantics and the actual deployed schema.

### 4.2 Concurrency and uncertain commit

The source-level PostgreSQL test defines:
- concurrent retries using the same idempotency key, expecting one enrollment and one existing result with identical child/credential IDs;
- competing enrollments using different idempotency keys against one challenge, expecting exactly one enrollment;
- a simulated lost COMMIT acknowledgement followed by a retry, expecting recovery from the durable idempotency binding;
- conflicting retries with a changed token or pairing code.

These are valuable test definitions. They are not evidence that the tests passed in the current CI run or against production.

### 4.3 Remaining enrollment risks

- The advisory lock uses `hashtextextended`; a hash collision can serialize unrelated keys, which is a performance issue rather than an authorization bypass. Correctness still depends on the primary-key/unique constraints.
- The existing idempotency binding is child-scoped and does not identify a parent Agent installation.
- The API process creates challenge expiry using its process clock, while redemption checks expiry using PostgreSQL time; clock skew can affect the boundary. Use one authoritative time source or explicitly bound skew.
- The transaction does not prove that a physical VPS is unique. A copied image can still attempt independent enrollment unless installation identity and clone-reset controls are implemented.
- The source test setup applies an explicit migration list; the migration ledger and cross-branch version reconciliation remain a separate prerequisite before any real deployment.

## 5. Credential lifecycle and owner authorization

### 5.1 Implemented transaction pattern

Credential revoke and rotate lock the owned `community_servers` row FOR UPDATE before changing credentials and active commands. Rotation checks an idempotency record while holding the child lock, revokes the prior active credential, cancels active commands, inserts a new credential and immutable rotation binding, writes audit evidence, then commits.

The partial unique active-credential index is a database backstop against two simultaneously active credentials for one child.

Owner command creation also locks the child row, checks owner identity and non-revoked state, checks the per-child idempotency key, inserts the command and audit event in one transaction.

### 5.2 Linearization against Agent operations

Heartbeat, poll, ACK and result paths use child-row locking and credential checks. The source explicitly rechecks the credential after acquiring the child lock in heartbeat and poll, and the ACK/result paths follow the server-first lock order described in the source comments.

This is intended to serialize Agent operations with owner revoke/rotate. The PostgreSQL owner test defines a concurrent ACK-versus-revoke case and accepts the operation outcome only when it is consistent with the race's serialization, then checks the revoked state and cancelled command.

### 5.3 Important semantic distinction

A successful credential revoke/rotation commits the Backend authorization change and command cancellation. It does **not** prove that a remote Agent process stopped executing a command already delivered to it. Commands in delivered/accepted/running states can have execution-unknown outcomes. The durable state must preserve that uncertainty instead of representing it as confirmed process termination.

### 5.4 Gaps

- Current revocation is child-credential scoped; there is no parent installation emergency-disable transaction.
- The source-level owner check is based on `owner_account_id` on the child row. No parent/child composite ownership invariant exists yet.
- The audit table is append-only by trigger, but actor ownership at event time still depends on the transaction that inserts the event.
- The reviewed source does not prove the production database role cannot disable triggers, alter tables or bypass the intended constraints. Role grants and privileged migration separation need operational verification.

## 6. Heartbeat and process-generation consistency

Heartbeat validates payload shape and bounds, locks the child row, rechecks credential validity, rejects retired generations and stale sequence numbers, updates generation history, updates the current child snapshot, then commits.

The intended invariants are:
- only the currently authorized child credential may advance its state;
- sequence numbers are monotonic within a process generation;
- a retired generation cannot become current again;
- generation history and the current child snapshot advance atomically;
- the child snapshot and generation history do not diverge after a successful commit.

The transaction structure supports these invariants for the reviewed code path. Further tests should explicitly cover:
- two simultaneous heartbeats with the same generation and adjacent sequence values;
- two different generations racing to become current;
- a delayed heartbeat from a retired generation after a newer generation is committed;
- failure injected between generation-history mutation and child snapshot update;
- process restart and restore from a stale database snapshot.

The reviewed source does not provide a separate installation-level process generation. Generation remains scoped to a child server, which is correct for independent child processes but insufficient to identify/revoke the Agent host process itself.

## 7. Command journal and state consistency

### 7.1 Implemented transaction shape

- Owner command creation inserts the command and `command.queued` audit event in one transaction.
- Poll locks the child row, rechecks credential, expires overdue queued commands, selects one queued command using FOR UPDATE SKIP LOCKED, binds it to the current process generation and changes it to delivered before commit.
- ACK and result operations validate child, credential and process generation and update command state under transaction/locks.
- Credential change cancels active commands and writes per-command audit events in the same transaction.

### 7.2 Database-level protections

The schema constrains operation/status values, JSON parameter shape, expiry and per-child idempotency. A partial unique index limits active lifecycle commands for a child.

### 7.3 State-machine invariants needing explicit coverage

The schema and reviewed application paths should be tested against a single formal transition matrix. At minimum:
- queued → delivered → accepted → running → succeeded/failed;
- delivered → rejected;
- queued/delivered/accepted/running → cancelled under credential change, with execution certainty preserved;
- queued/delivered/accepted/running → expired only under documented expiry rules;
- terminal states never transition back to active states;
- duplicate ACK/result is idempotent only when the repeated payload matches the original accepted result;
- a command delivered to generation G cannot be acknowledged by generation H;
- command result and audit record commit atomically;
- no command can be delivered after child or installation disable has linearized.

Do not infer that every transition above is currently enforced by database constraints. A formal table of allowed transitions, source guards and database constraints is required. Add DB constraints/triggers only after reviewing existing historical rows and transition compatibility.

### 7.4 Idempotency key scope

Command idempotency is unique per `community_server_id`, not global per owner or installation. This is appropriate for child-specific operations. The target design should retain child-scoped command idempotency while adding installation-level request identity only for operations that actually mutate installation state.

## 8. Parent installation and child-server consistency

This is the largest architectural gap.

The approved target topology is one installation identity and private key per VPS Agent installation, with N independently managed child game servers. The reviewed v1 schema instead binds each credential directly to one `community_server_id`, and each enrollment creates one child row.

Therefore the current database cannot enforce:
- one parent installation per VPS identity;
- one installation owning multiple child servers;
- child attachment/detachment history;
- installation owner and child owner consistency;
- installation-level disable/revoke before child command acceptance;
- atomic child transfer between installations;
- installation key rotation and clone identity replacement;
- parent-first locking across installation and child mutations.

Do not retrofit these guarantees by treating `community_server_id` as an installation ID. They are different identities and have different lifecycle/security scopes.

### Required target relational model

Before production v2:
1. introduce a distinct `community_agent_installations` parent with immutable installation ID, owner account, public-key thumbprint, credential/key state, lifecycle state and timestamps;
2. attach child `community_servers` through an explicit installation FK while preserving the child server's independent ID and operational state;
3. enforce owner consistency at the database boundary, preferably through a composite key/FK or equivalent constraint reviewed for PostgreSQL correctness;
4. enforce the allowed number of active attachments and installation-key uniqueness with appropriate unique constraints;
5. preserve attachment, detach, transfer, disable and key-rotation history as append-only events;
6. define parent-first lock order for every operation that touches both installation and child;
7. ensure every Agent request checks parent installation state and child credential/state in the same transaction;
8. backfill existing v1 child rows deterministically as one installation per existing child unless a separately verified mapping proves otherwise;
9. never merge existing installations based only on owner account, IP address, hostname or copied image metadata.

No parent schema or migration is created by this audit.

## 9. Transaction and failure matrix

| Operation | Expected atomic unit | Failure invariant |
|---|---|---|
| Pairing redemption | child + credential + challenge consume + idempotency + audit | all commit or none; retry resolves uncertain commit |
| Heartbeat | generation history + current child snapshot | neither can advance alone |
| Command creation | command + audit | no unaudited committed command |
| Command delivery | expiry updates + generation binding + delivered state | no response for a command not durably delivered |
| ACK/result | command transition + audit/result evidence | no partial terminal transition |
| Credential rotation | old credential revoke + command cancellation + new credential + idempotency + audit | no two active credentials; no partial rotation |
| Credential revoke | credential revoke + command cancellation + audit | authorization disable commits atomically |
| Installation disable (target) | parent disable + child-operation fencing/outbox state | no child operation accepted after disable linearization |
| Child detach (target) | attachment state + command fence/cancellation + audit | no old Agent can continue to mutate detached child |

The table defines acceptance behavior; it does not claim that every target operation currently exists.

## 10. Isolation, deadlocks and lock ordering

The reviewed child-level paths use a server-first lock order for heartbeat/poll/ACK/result and owner revoke/rotate/command creation. This reduces deadlock risk for current v1 operations.

The future parent model requires a global order such as:
1. installation row;
2. child server row(s), in deterministic sorted ID order;
3. credential rows;
4. command rows, in deterministic sorted ID order;
5. append-only audit/event inserts.

Before v2 implementation:
- inventory every transaction that touches more than one of these entities;
- document lock acquisition order in code and architecture;
- avoid transactions that lock child then later parent;
- sort multi-child lock acquisition deterministically;
- use bounded transaction duration and explicit retry handling for PostgreSQL deadlock/serialization errors;
- never retry a transaction with non-idempotent external side effects inside it;
- keep network calls and process-control RPCs outside database transactions; use an outbox/inbox protocol for durable handoff.

The current v1 child-first pattern must not be mixed casually with a parent-first v2 path.

## 11. Migration and restore integrity gates

Migration history reconciliation remains mandatory. The reviewed migration filenames include provisional numbering and comments requiring reconciliation. Do not assume the local migration set is a clean linear production history.

Before any schema change:
- collect read-only migration ledger snapshots from every supported environment;
- compare version, name and checksum;
- identify branch-only migrations and collisions;
- verify the migration runner's serialization and checksum behavior;
- rehearse additive expand/backfill/validate/cutover/contract on a disposable PostgreSQL 19 database;
- test both fresh install and upgrade from every supported schema baseline;
- verify rollback/forward-recovery procedures and backup restore.

After restoring a database snapshot, Agent ingress must remain disabled until credential revocation, installation state, process generations, active commands and owner mappings are reconciled. A stale snapshot can resurrect revoked credentials or lose later command transitions. Restore is not safe merely because PostgreSQL reports a successful restore.

No live database, migration ledger, backup or restore was accessed for this audit.

## 12. Required verification suite

Add or maintain PostgreSQL 19 integration tests for:

1. concurrent same-key enrollment, same challenge/different keys, and lost COMMIT acknowledgement;
2. credential rotation versus heartbeat, poll, ACK and result;
3. credential revoke versus command creation and delivery;
4. simultaneous heartbeat sequence increments and generation changes;
5. command idempotency with same key/same payload and same key/different payload;
6. command transition matrix, including duplicate and stale-generation requests;
7. audit/event atomicity under injected SQL failures;
8. append-only enforcement under the actual runtime DB role;
9. foreign-key/unique/check constraints under concurrent inserts;
10. parent installation with multiple children and cross-owner attachment attempts;
11. installation disable racing with every child Agent operation;
12. detach/re-attach fencing and uncertain execution outcomes;
13. key rotation and old-key replay rejection;
14. restore from a deliberately stale snapshot with ingress held closed;
15. deadlock and serialization retry behavior under concurrent multi-child operations.

Use deterministic barriers rather than timing-only sleeps for race tests. Assert final database rows and audit history, not only HTTP status codes. Run the suite repeatedly under realistic pool limits and report the exact PostgreSQL version and test command.

## 13. Severity register

| ID | Severity | Finding | Required action |
|---|---|---|---|
| INT-100-01 | Critical | No parent installation entity or parent-child relational invariant | Implement v2 parent model before claiming installation topology |
| INT-100-02 | High | Current ownership and credential integrity are child-scoped only | Preserve v1 boundaries; add parent checks transactionally |
| INT-100-03 | High | Full command state-transition matrix is not proven by schema alone | Formalize and test every transition |
| INT-100-04 | High | Migration history includes provisional/cross-branch numbering | Reconcile ledgers before migration |
| INT-100-05 | High | Production DB role/trigger enforcement is unverified | Verify grants and separate runtime/migration roles |
| INT-100-06 | High | Restore can reintroduce stale authorization and command state | Keep ingress closed until reconciliation |
| INT-100-07 | Medium | Challenge creation and redemption use different clocks | Use authoritative DB time or bounded-skew policy |
| INT-100-08 | Medium | Some semantic invariants rely on application transaction discipline | Add deterministic PostgreSQL race/failure tests |
| INT-100-09 | Medium | Audit append-only triggers do not alone prove actor authorization | Verify transaction path and runtime privileges |

## 14. Acceptance gates

Do not mark data integrity or transactional consistency complete until:
- the v1 schema and migration history are reconciled across supported environments;
- PostgreSQL 19 integration tests pass for all current child-scoped invariants and failure cases;
- every command transition is specified, enforced and tested;
- runtime DB privileges cannot bypass intended integrity controls;
- parent installation and child server are distinct relational entities;
- composite owner/attachment constraints and installation-level disable semantics are implemented;
- parent-first lock ordering is applied consistently;
- stale restore recovery blocks Agent ingress until authorization and command reconciliation completes;
- test evidence, migration checksums, DB version and CI run are recorded.

## 15. Changes and verification limits

This audit changes documentation only. It does not modify application code, SQL migrations, database contents, migration history, CI configuration, deployment, VPS configuration or secrets. No tests, typecheck, build, CI run, live database query, migration rehearsal, concurrency test, fault injection, backup restore or production verification was executed as part of this audit.

A successful source review is not proof of runtime correctness. The acceptance gates above remain open until backed by recorded test and operational evidence.
