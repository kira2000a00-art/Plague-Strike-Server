# Community Agent Child Attachment, Detachment & Ownership Invariant Audit

**Audit:** 094  
**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Branch:** `fix/community-agent-owner-api`  
**Status:** source-backed lifecycle and data-integrity audit; target contract only.  
**Scope:** attach/detach of child community servers, parent/child ownership equality, credential boundaries, command fencing, transaction ordering and lifecycle races.  
**No implementation claim:** no runtime code, SQL migration, tests, database, CI configuration, deployment or VPS state was changed or exercised.

## 1. Executive decision

The reviewed branch still implements a one-server-per-enrollment model. It has no installation parent, child attachment relation, attach/detach route, or database-enforced parent-owner/child-owner invariant.

The approved topology remains:

**one VPS/host = one logical Community Agent installation; one installation manages N independently scoped child game servers.**

Audit 093 defines the v2 installation identity and per-child authorization contract. This audit defines the lifecycle boundary for attaching and detaching a child without allowing:
- a child to be attached to two installations;
- a child owned by account A to be attached to an installation owned by account B;
- an old Agent/process generation to continue executing commands after detach;
- a detached child to retain authorization through a stale installation credential;
- a child to lose its command, process, credential or audit history during reassignment.

**Decision:** attachment is an explicit, owner-authorized, transactional lifecycle transition. Detachment is a fenced transition, not a foreign-key update. Ownership equality must be enforced by PostgreSQL, not only by application checks.

## 2. Evidence reviewed

Current branch:
- `src/community-agent-http-handler.ts`
- `src/postgres-community-agent-store.ts`
- `src/community-server-owner-http-handler.ts`
- `src/community-server-owner-store.ts` (where present in this branch)
- `src/postgres-community-agent-owner.test.ts`
- `migrations/055_community_agent_control_plane.sql`
- `migrations/056_community_agent_fencing_and_rate_limits.sql`
- `migrations/067_community_agent_owner_command_rate_limit.sql`
- `migrations/068_community_agent_credential_lifecycle.sql`
- `migrations/069_community_agent_enrollment_recovery.sql`

Architecture:
- Audit 083 — schema/migration reconciliation.
- Audit 092 — installation lifecycle, multi-server ownership and decommissioning.
- Audit 093 — v2 enrollment, identity binding and multi-server authorization contract.

No live database, production Agent, running game process or VPS was inspected. The source review describes the checked branch only.

## 3. Current implementation facts

### 3.1 No parent/child relationship exists

Migration 055 defines `community_servers.owner_account_id` directly. There is no `community_agent_installations` parent table and no `installation_id` column/relation on `community_servers`.

The Agent credential table references `community_servers` directly:
- `community_agent_credentials.community_server_id` is a foreign key to the child server row;
- the partial unique index permits one active credential per server;
- there is no installation-scoped credential or key-binding record in the reviewed v1 schema.

Enrollment in `PostgresCommunityAgentStore.redeemPairingChallenge` locks a pairing challenge, inserts one `community_servers` row using the challenge's account and label, inserts one credential scoped to that server, consumes the challenge, writes the enrollment recovery record and appends `agent.enrolled`.

### 3.2 Owner operations are child-scoped today

The reviewed owner store:
- lists servers using `owner_account_id`;
- reads details by `community_server_id + owner_account_id`;
- creates commands after locking the owned server row;
- rotates/revokes credentials after locking the owned server row.

There are no installation attach/detach operations in the reviewed HTTP routes or Store methods. Existing owner command and credential lifecycle operations use child-server row locking; they do not acquire an installation parent lock because no parent exists today.

### 3.3 Existing child lifecycle evidence must remain child-scoped

The existing schema and Store keep these records keyed to `community_server_id`:
- process generation and retired-generation history;
- heartbeat sequence and telemetry;
- command journal, command idempotency and delivery state;
- ACK/result transitions;
- credential history and rotation idempotency;
- append-only server audit events.

Do not move these records onto the installation parent. An installation is the Agent host identity and management principal; a child remains the independently fenced execution target.

## 4. Target relational model

The target must distinguish the following entities:

| Entity | Responsibility | Identity/constraint |
|---|---|---|
| Installation | Agent host identity, owner, lifecycle and public-key binding | `installation_id` primary key |
| Installation credential/key | Authenticate one installation and prove key possession | Installation-scoped, revocable, thumbprint-bound |
| Child community server | Game-server identity, owner-visible config and runtime state | Existing `community_server_id` remains stable |
| Attachment relation | Current and historical membership of child in installation | One active attachment per child |
| Child command/process records | Runtime execution and fencing | Remain keyed to child ID |

The attachment relation may be represented by a nullable `community_servers.installation_id` plus an attachment lifecycle record, or by a separate relation table. The final schema choice must be made after migration-ledger reconciliation. Regardless of representation, it must preserve:
- at most one active parent installation per child;
- explicit attach/detach lifecycle state;
- historical attachment evidence;
- installation-owner equals child-owner;
- no cascade deletion of child runtime/audit evidence.

A plain nullable foreign key alone does not preserve historical attach/detach evidence. A separate append-only lifecycle event or history table is required if the relation itself is overwritten.

## 5. Database-enforced ownership invariant

Required invariant:

`child.owner_account_id = parent.owner_account_id`

The application must validate this for useful error handling, but PostgreSQL must enforce it against races and alternate write paths.

Preferred relational pattern, subject to exact schema review:
1. Parent has unique key `(installation_id, owner_account_id)`.
2. Child attachment stores both `installation_id` and `owner_account_id` (or equivalent relation columns).
3. Composite foreign key references the parent's matching `(installation_id, owner_account_id)`.
4. The child owner is immutable through ordinary attachment operations; any ownership change goes through a separate explicit transfer protocol.
5. A unique constraint/index prevents more than one active attachment for the same child.

Do not implement the invariant as a trigger that trusts caller-supplied owner IDs without independently resolving the parent. Do not accept `ownerAccountId` from an Agent or owner request body as authority.

The authenticated owner account must come from the established session. During Agent operations, the authenticated installation is resolved from the verified installation credential and proof-of-possession identity. The child must then be selected by both child ID and installation membership inside the same transaction.

## 6. Attach contract

Proposed owner operation (route naming is illustrative and must be reconciled with the existing API conventions):

`POST /v2/community-agent/installations/{installationId}/children/{communityServerId}/attach`

The owner must be authenticated and authorized for both the installation and the child. The request must not select either owner account.

### Preconditions

Attachment is permitted only if all conditions are true:
1. Installation exists and is in an attachable active state.
2. Installation belongs to the authenticated owner.
3. Child exists and belongs to that same authenticated owner.
4. Child is not revoked, decommissioned, transferring or otherwise terminal.
5. Child has no active attachment to another installation.
6. Child has no unresolved command execution whose outcome could be confused across Agent identities.
7. Child's existing Agent credential state is reconciled; v1 bearer credentials are not silently upgraded to installation credentials.
8. The target installation's identity/key/credential is active and not under recovery, clone quarantine or decommission.
9. The operation's idempotency key is new or an exact retry of the same immutable request.

An already attached child is not automatically treated as a successful attach. Exact same-operation retry may return the prior result; a different installation or changed request must conflict.

### Atomic transition

Within one transaction:
1. Lock installation parent.
2. Lock child server.
3. Lock relevant installation credential/key lifecycle rows.
4. Lock child credential/command state as required.
5. Recheck owner equality, installation state, child state and attachment absence.
6. Persist the attachment and immutable idempotency binding.
7. Append installation/child lifecycle audit evidence.
8. Commit.

The operation must not create, transfer or rotate child identity implicitly. It only establishes the authorized parent-child management relationship.

### Attach idempotency

Persist an immutable request binding covering:
- installation ID;
- child server ID;
- authenticated owner account;
- operation kind;
- idempotency key;
- expected current attachment state/version.

Exact retry returns the original result. Reusing the key with a different child, installation, owner or operation parameters returns conflict. Concurrent identical attach requests must produce one attachment.

## 7. Detach contract

Proposed owner operation:

`POST /v2/community-agent/installations/{installationId}/children/{communityServerId}/detach`

Detachment must not be implemented as a simple `UPDATE community_servers SET installation_id = NULL`. It changes which Agent may control a process and therefore requires fencing.

### Preconditions

- Installation and child are currently attached to each other.
- Authenticated owner owns both.
- No ownership transfer or parent decommission is concurrently in progress.
- Any unresolved command state is evaluated and recorded.
- The request has a durable idempotency binding.

### Required detach phases

**Phase A — Freeze**
- Mark the child attachment as detaching under parent/child locks.
- Reject new owner commands that require Agent execution for that child.
- Reject new poll/delivery/ACK/result mutations from the detaching installation after the transition's authorization boundary.
- Do not accept a stale cached membership decision.

**Phase B — Fence**
- Retire the current child process generation and prevent it from becoming current again.
- Cancel queued commands as not started.
- Mark delivered/accepted/running commands as execution-unknown unless an authoritative terminal result already exists.
- Preserve all command records and append transition/audit evidence.
- Do not claim the game process has stopped merely because Backend detached the child or revoked credentials.

**Phase C — Confirm or quarantine**
- If the Agent is reachable, a separately specified authenticated stop/fence acknowledgement may confirm process shutdown.
- If the Agent is unreachable or cannot prove the old process is fenced, retain an explicit `detached_unverified` / quarantine state.
- A child in quarantine must not be attached to another installation until an owner/operator recovery procedure resolves the old execution identity.
- Backend must not infer physical process termination from a timeout.

**Phase D — Commit detached state**
- Only after the fencing policy is satisfied, transition attachment to detached (or to the explicitly documented unverified quarantine state).
- Append immutable history and audit records.
- Retain child identity, owner, telemetry, commands, process generations and credentials/revocations as historical records.

A detach API may return an accepted/in-progress state while fencing is unresolved. It must not return a final “safe to reattach” result before the required fence is confirmed.

## 8. Reattachment and movement between installations

Moving a child from installation A to installation B is not an atomic pointer swap.

Required sequence:
1. Owner-authorized detach from A.
2. Freeze new commands and fence A's child process generation.
3. Resolve or quarantine execution-unknown commands.
4. Confirm the child is safe to reattach under the selected recovery policy.
5. Verify installation B and child still belong to the same owner.
6. Attach to B through a new idempotent operation.
7. Bind the next process generation to B's authenticated installation context.
8. Preserve the full A → detached → B history.

Do not permit a child to be attached to B while A can still poll, ACK, report results or execute a command for it. Do not reuse an old process generation as proof of a new Agent attachment.

Ownership transfer is separate from movement between installations. If owner changes, use the explicit old-owner initiation/new-owner acceptance protocol from audit 092, rotate the installation credential/key boundary and invalidate old owner/Agent authorization.

## 9. Authorization matrix

| Actor/operation | Installation check | Child check | Allowed scope |
|---|---|---|---|
| Owner attach | Authenticated owner owns parent | Same owner owns child; no active attachment | One specified child |
| Owner detach | Authenticated owner owns parent | Child is currently attached to parent | One specified child |
| Agent heartbeat | Active installation credential + valid DPoP | Child attached to that installation and active | One child |
| Agent poll | Same | Same; command belongs to child | One child's queue |
| Agent ACK/result | Same | Command, child and process generation all match | One command on one child |
| Owner command | Owner owns parent/child; attachment active | Child not frozen/detaching | One child |
| Installation revoke | Owner owns parent | Blocks every attached child operation | Entire installation |
| Child revoke/decommission | Owner owns parent/child as applicable | Child lifecycle state valid | One child; does not imply VPS destruction |

An installation credential must never authorize an arbitrary child ID. Every Agent Store operation must include the installation principal and child ID and perform the membership check transactionally.

## 10. Global lock order and deadlock prevention

Target global lock order:

1. Installation parent row.
2. Affected child rows in deterministic UUID order.
3. Installation credential/key rows.
4. Child credential rows (v1 compatibility only).
5. Child process-generation and command rows.
6. Attachment/idempotency lifecycle rows as defined by the final schema.
7. Append-only audit inserts.

The final position of attachment/idempotency rows must be validated against actual foreign-key and unique-index locking behavior before implementation. The list is a target ordering contract, not a claim that PostgreSQL automatically locks all referenced rows in this order.

Important compatibility finding: current v1 owner command, credential rotation and credential revoke paths lock the child server first. Once an installation parent exists, mixing those server-first paths with parent-first v2 paths can create a lock-order inversion. All shared lifecycle paths must be refactored or isolated by an explicit compatibility strategy before enabling mixed v1/v2 attachment operations.

Required tests:
- attach vs attach of same child to two installations;
- attach vs detach on the same child;
- detach vs owner command creation;
- detach vs poll, ACK and result;
- parent revoke vs attach and every child Agent operation;
- child revoke/decommission vs attach;
- child ownership transfer vs attach;
- attach vs concurrent child credential rotation/revoke;
- concurrent operations on two children requested in opposite order;
- exact attach/detach retries and altered-key conflicts;
- Agent crash after freeze, after fence and before final detach commit;
- Agent unreachable during detach;
- old installation attempting heartbeat/poll/ACK/result after detach;
- old process generation replay after reattachment to a new installation;
- database constraint rejection for mismatched parent/child owner IDs;
- API and direct Store calls attempting cross-owner attachment.

Tests must use PostgreSQL 19 and exercise independent database connections. Mock-only tests cannot establish lock serialization or FK enforcement.

## 11. Data retention and deletion boundary

Detach is not deletion. Decommission is not detach. Credential revoke is not proof that the Agent host or game process is gone.

Do not cascade-delete:
- child server identity;
- commands and idempotency records;
- process-generation history;
- credential and rotation history;
- append-only child audit events;
- attachment lifecycle evidence.

Existing migrations use `ON DELETE RESTRICT` for important dependent records and append-only protections for selected audit/recovery tables. Preserve that evidence model. Any future purge requires a separate retention/legal/operational policy, export verification and explicit authorization; it is not part of attach/detach.

## 12. Migration and rollout guardrails

- Do not write/apply migration SQL until the cross-branch migration ledger and checksums are reconciled (audits 072/083).
- Backfill one installation per existing v1 server only as an explicit compatibility mapping; do not infer common installations from display labels, IPs or guessed host identity.
- Preserve every existing server ID, owner, credential/revocation, process generation, command and audit record.
- Existing v1 credentials remain server-scoped and must not gain access to newly attached sibling children.
- Do not allow v1 and v2 code paths to mutate attachment state without a common locking/authorization contract.
- Deploy database constraints before enabling attach routes; verify constraint validation against all existing rows.
- Roll out behind a disabled feature flag until integration, race, recovery and authorization tests pass.
- Do not enable Server Manager attachment controls before Backend enforcement exists.

## 13. Findings

| ID | Severity | Finding |
|---|---|---|
| ATT-094-01 | Critical | No installation parent or child attachment relation exists in the reviewed branch schema. |
| ATT-094-02 | Critical | No database-enforced installation-owner/child-owner equality can exist in the current schema. |
| ATT-094-03 | Critical | No attach/detach routes or Store transitions exist in the reviewed Agent/owner handlers. |
| ATT-094-04 | Critical | Existing v1 credentials are directly server-scoped; silently widening them would cross the approved authorization boundary. |
| ATT-094-05 | High | Current owner command and credential lifecycle paths lock child rows first; introducing parent-first locks requires coordinated refactoring to avoid deadlocks. |
| ATT-094-06 | High | Detach without process-generation fencing can leave a stale Agent able to execute or report commands after reassignment. |
| ATT-094-07 | High | A timeout or credential revocation does not prove the old game process/VPS has stopped; unresolved detach must remain quarantined. |
| ATT-094-08 | High | Reattachment must be a separate operation after safe detach; pointer swap is unsafe. |
| ATT-094-09 | High | Attachment idempotency and immutable lifecycle history are not represented in the current schema. |
| ATT-094-10 | Medium | Existing RESTRICT and append-only evidence constraints preclude treating detach/decommission as physical deletion. |

## 14. Verification limits

- Confirmed the 094 target file did not exist on the reviewed branch before creation.
- Reviewed the current Agent handler, Store, owner lifecycle paths, migrations and audits 092/093.
- No implementation code or SQL changed.
- No database was queried or modified.
- No tests, typecheck, build, CI, deployment or VPS actions were run.
- No real attach/detach lifecycle or multi-server Agent exists in the reviewed implementation to exercise.
- This is a source-backed design audit, not a claim of runtime or production verification.

## Final decision

**The current branch cannot safely attach or detach child servers because the parent installation model and lifecycle transitions are not implemented.** The target must enforce owner equality in PostgreSQL, serialize all parent/child operations using one global lock order, freeze and fence child execution before detach, quarantine unresolved execution, and preserve child history. Reattachment is permitted only after the previous installation is demonstrably unable to act on that child. Keep v1 server-scoped until v2 is implemented and tested.
