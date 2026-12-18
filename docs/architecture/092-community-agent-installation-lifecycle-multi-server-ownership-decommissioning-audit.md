# Community Agent Installation Lifecycle, Multi-Server Ownership & Decommissioning Audit

**Audit:** 092  
**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Branch:** `fix/community-agent-owner-api`  
**Status:** source/schema audit only. No runtime changes, migration, database operation, tests, deployment or VPS operation performed.

## 1. Executive summary

The current Community Agent data model is **single-server-per-enrollment**, not the approved one-VPS/one-installation/managing-many-child-servers topology.

Current implementation:
- Pairing challenge is bound to an account and a display label.
- Redeeming it creates one `community_servers` row and one Agent credential.
- The credential is directly bound to that single `community_server_id`.
- Heartbeat, process generation, commands and audit records are scoped to that server.
- Owner list/detail and credential rotate/revoke are server-scoped.
- Server revocation is not exposed as a complete owner-facing lifecycle operation in the reviewed routes.
- No installation parent, installation identity, multi-child attachment, ownership transfer, decommission workflow, purge workflow or reactivation workflow was found.

This does not meet the previously approved topology:
**one VPS/host = one logical Community Agent installation; one installation manages N independent game-server instances.**

The current model should not be stretched by treating a single `community_servers` row as both the Agent installation and the game-server instance. That conflates host identity, owner relationship and child process lifecycle.

## 2. Evidence reviewed

- `migrations/055_community_agent_control_plane.sql`
- `migrations/056_community_agent_fencing_and_rate_limits.sql`
- `migrations/068_community_agent_credential_lifecycle.sql`
- `migrations/069_community_agent_enrollment_recovery.sql`
- `src/postgres-community-agent-store.ts`
- `src/community-agent-http-handler.ts`
- `src/community-server-owner-http-handler.ts`
- `src/api-http-application.ts`
- `src/postgres-maintenance.ts`
- `src/maintenance.ts`

The review confirms source/schema contracts only. It does not establish the deployed database schema, live API behavior or actual VPS state.

## 3. Current identity and ownership model

### 3.1 Enrollment creates a server, not an installation

The pairing challenge stores `account_id` and `server_label`. Redemption locks the challenge, reads those fields, inserts:
1. `community_servers(community_server_id, owner_account_id, display_name)`;
2. `community_agent_credentials(credential_id, community_server_id, token_digest)`;
3. immutable enrollment idempotency binding;
4. `agent.enrolled` server audit event.

The owner identity is derived from the challenge created under the authenticated account. It is not accepted from the enrollment request body. This is a useful ownership control.

But the schema has no `community_agent_installations` parent, no installation ID, no installation public-key identity, and no child-to-parent relationship. One successful pairing therefore provisions one logical community server with one credential.

### 3.2 Credential boundary is currently per server

`community_agent_credentials.community_server_id` references `community_servers`. A partial unique index permits at most one non-revoked credential per server.

This is internally consistent for a one-Agent/one-server protocol, but it cannot represent one installation credential authorizing a set of child servers while preserving child-level command scopes.

### 3.3 Child-scoped records are a sound pattern to retain

The following are already scoped by `community_server_id` and should remain child-server scoped in the target design:
- heartbeat and current telemetry on `community_servers`;
- process generation history;
- commands and their idempotency keys;
- command lifecycle and delivered process generation;
- server audit events.

Do not move child command ownership or process state wholesale onto the parent installation. A parent installation authenticates and manages; each child server remains an independently fenced execution target.

## 4. Lifecycle API coverage

### Present in inspected owner API/store

- Owner lists active/non-revoked community servers.
- Owner reads a server detail, including credential status.
- Owner creates a command for a specific server.
- Owner rotates or revokes that server's Agent credential.
- Credential revoke/rotate cancels active commands and writes audit outcomes.
- Pairing challenge creation and enrollment exist in the current design, but the Store implementation gap documented in audits 086/087 must be resolved before claiming the full flow is operational.

### Missing or not found in inspected source

- Installation create/list/detail API.
- Installation identity registration and proof-of-possession.
- Attach/detach child server to installation.
- Enforce child owner equals installation owner at database level.
- Installation credential issue/rotate/revoke.
- Installation-wide emergency disable.
- Owner-requested server decommission endpoint.
- Installation decommission endpoint.
- Ownership transfer with explicit acceptance/reauthorization.
- Recovery/re-enrollment that preserves historical child-server identity safely.
- Soft-delete/archival state and operator-visible lifecycle status.
- Safe final purge with dependency-aware retention.
- Re-activation policy after revoke/decommission.
- Idempotency contract for each lifecycle transition.

Do not interpret credential revocation as server decommissioning. It disables Agent authentication, but does not itself prove that the VPS, game process, files, player data or billing/ownership obligations have been removed.

## 5. Multi-server target model

Recommended logical model (design only; no SQL authored here):

### Parent: `community_agent_installations`
- `installation_id` UUID primary key;
- `owner_account_id` authenticated owner binding;
- immutable installation identity/public-key thumbprint;
- lifecycle state: pending, active, suspended, decommissioning, decommissioned, compromised;
- created/activated/last-seen/revoked/decommissioned timestamps;
- protocol/software version and last authenticated contact;
- enrollment and lifecycle idempotency references.

### Installation credentials / key lifecycle
- installation-scoped credential records;
- digest-only bearer compatibility while v1 is supported;
- v2 public-key thumbprint and proof-of-possession binding;
- rotation/revocation history;
- no private key stored in Backend;
- explicit clone detection and re-enrollment path.

### Child: `community_servers`
- retain independent `community_server_id`;
- add `installation_id` foreign key;
- retain owner-visible name, telemetry, process generation and revocation state;
- ensure child ownership is consistent with parent installation ownership;
- preserve independent child lifecycle and command state.

### Database-enforced owner invariant

A plain application check is insufficient for durable cross-table ownership consistency. Use a composite key/unique parent key and composite foreign key or an equivalent database-enforced design so a child cannot be attached to an installation owned by a different account.

The exact SQL should be selected only after migration-ledger reconciliation and review of existing owner records. Do not rely on an unenforced convention.

## 6. Lifecycle state machines

### Installation
- pending_enrollment → active;
- active → suspended (owner/operator security action);
- active/suspended → decommissioning;
- decommissioning → decommissioned;
- active → compromised (security response);
- compromised → re-enrollment/recovery only through an explicit verified procedure.

Terminal decommissioning must not silently return to active. Reinstalling the same VPS should create a new installation identity unless an audited recovery procedure explicitly proves continuity.

### Child server
- provisioned/registered → active;
- active → draining (stop accepting new commands);
- draining → decommissioned;
- active → suspended/revoked;
- revoked/decommissioned should not accept heartbeat, poll, ACK or result operations.
- Reattachment to another installation must be a distinct authorized transition with command fencing and audit.

These are target states, not current implementation claims.

## 7. Ownership transfer

No ownership transfer flow was found. A safe future transfer must not be a simple UPDATE of `owner_account_id`.

Required controls:
1. Current owner authenticates and explicitly initiates transfer.
2. Target owner accepts using a short-lived, single-use transfer challenge.
3. Both parties and the exact installation/child scope are bound to the challenge.
4. Existing sessions/commands are evaluated; new destructive commands are frozen during transfer.
5. Agent credential/key rotation occurs at the ownership boundary.
6. All old owner access is revoked atomically with the ownership change.
7. Audit records capture initiator, accepter, scope, timestamps and outcome.
8. Idempotency supports lost responses without repeating transfer.
9. Child servers cannot be split from an installation accidentally; transfer scope must be explicit.
10. Transfer must fail closed if the installation is compromised, already decommissioning, or has unresolved execution-unknown commands.

Do not transfer ownership by trusting an account ID supplied in the request body.

## 8. Decommissioning and deletion

Decommissioning is not equivalent to deleting a database row.

### Required staged workflow

1. **Authorize:** authenticated owner or explicitly authorized operator requests decommission.
2. **Freeze:** mark installation/child as decommissioning and reject new commands.
3. **Revoke:** revoke installation credentials and prevent further Agent authentication.
4. **Reconcile commands:** classify queued as not-started where provable; delivered/accepted/running as execution-unknown unless Agent evidence resolves them.
5. **Stop host processes:** issue a separately authenticated, bounded shutdown workflow while the Agent is still reachable, or require owner-side VPS shutdown if unreachable. Do not claim the process stopped merely because credentials were revoked.
6. **Detach resources:** detach child servers only through explicit audited operations; preserve owner and installation history.
7. **Archive:** retain audit, credential lifecycle, command outcomes and transfer/decommission evidence according to approved policy.
8. **Finalize:** mark decommissioned; ensure tokens and keys are unusable.
9. **Purge later:** only after retention expiry, legal/support checks, and dependency reconciliation.

If the Agent is unreachable, decommissioning must remain in an explicit incomplete/host-unverified state. Backend cannot remotely prove that a process or VPS has been destroyed.

### Foreign-key implications

Current migrations use `ON DELETE RESTRICT` for credentials, commands, audit events and enrollment recovery references. The append-only audit table and enrollment idempotency table have mutation-rejecting triggers.

This is deliberate evidence preservation. A future delete endpoint cannot simply issue `DELETE FROM community_servers`; dependent rows and audit history prevent or should prevent destructive cascade deletion.

Prefer lifecycle state plus archival/retention policy. Physical purge, if ever approved, should be a separate controlled maintenance procedure with explicit dependency handling and verifiable export.

## 9. Reinstall, clone and recovery

- A disk image clone must not inherit a usable installation identity/private key.
- First boot of a clone must detect missing/duplicate identity and require identity reset/enrollment.
- Restoring the same host should not silently mint a second child-server identity.
- Losing the private key or plaintext Agent credential cannot be repaired from a Backend digest.
- Revoke the old installation credential/key and re-enroll through owner authorization.
- Child server IDs and command history should not be silently reused for a different physical server or owner.
- If a child is moved to a different installation, fence the old Agent generation and reconcile all in-flight commands before attachment.
- Software identity alone does not prove unique physical VPS hardware; provider attestation would be a separate optional trust source.

## 10. Concurrency and authorization requirements

Every lifecycle mutation needs a documented lock order and state transition contract.

Recommended baseline:
- owner session/account authorization first;
- lock installation parent row;
- lock affected child server rows in deterministic UUID order;
- lock installation credential rows;
- lock child credentials/commands as required;
- write state change and audit evidence atomically.

All Agent operations must authorize the installation credential and then prove that the addressed child belongs to that installation. The client must not be able to choose an arbitrary `community_server_id` outside its installation.

Avoid child→parent locking in one path and parent→child in another. That creates deadlock risk. Define a global order before implementation and add race tests.

Required race cases:
- owner decommission vs heartbeat;
- decommission vs poll/ACK/result;
- installation revoke vs all child operations;
- child detach vs command creation;
- transfer acceptance vs old-owner command creation;
- transfer vs credential rotation/revocation;
- two simultaneous decommission requests;
- decommission retry after lost response;
- reinstall/clone enrollment vs original installation heartbeat;
- parent revoke vs child attach;
- multiple children updated in deterministic order.

## 11. Migration and compatibility guardrails

Audits 072/083 identify unresolved historical migration numbering/checksum reconciliation. Therefore:
- do not add or apply topology migrations until read-only schema_migrations snapshots from every supported database are reconciled;
- preserve exact historical migration files and checksums;
- use additive expand/backfill/validate/cutover phases;
- backfill one installation per existing community server initially;
- map each existing server's credential history to its new installation;
- preserve revocation timestamps and owner associations;
- do not merge existing server rows based on labels, IP addresses or guessed VPS identity;
- retain v1 per-server auth compatibility until explicit v2 enrollment and client support are proven;
- do not synthesize private keys or DPoP proofs for existing bearer credentials;
- keep Delivery Lease migration history separate until its own cross-branch reconciliation is complete.

No migration SQL was authored or applied in this audit.

## 12. Test matrix required before implementation is production-ready

- One installation can manage multiple child servers with independent heartbeat/process generation.
- One child cannot be attached to two installations simultaneously.
- Child owner must always equal parent owner at the database boundary.
- Installation credential can manage only attached children.
- A credential for installation A cannot poll/ACK/result against a child of installation B.
- Revoking installation identity blocks every child operation.
- Revoking one child does not unintentionally revoke unrelated siblings.
- Child detach fences old generation and prevents stale command execution.
- Transfer invalidates old owner access and rotates installation credentials.
- Transfer retries are idempotent; altered retry conflicts.
- Decommission rejects new commands and records a durable audit trail.
- In-flight commands become reconciled or explicitly execution-unknown; none are silently requeued.
- Unreachable Agent remains host-unverified; Backend does not claim process termination.
- Physical purge cannot bypass retention, foreign keys or append-only audit.
- Clone/reinstall cannot reuse identity.
- Concurrent lifecycle races obey one lock order and do not deadlock.
- Restore from backup followed by lifecycle reconciliation cannot reactivate revoked credentials.

## 13. Findings

| ID | Severity | Finding |
|---|---|---|
| LCM-092-01 | Critical | Current schema and enrollment are one-server-per-pairing; approved one-installation-to-many-servers topology is not implemented. |
| LCM-092-02 | High | Agent credential is scoped directly to one community server; no installation-level identity or child authorization boundary exists. |
| LCM-092-03 | High | No complete installation/child decommissioning workflow or owner-facing server revocation lifecycle was found in reviewed routes. |
| LCM-092-04 | High | Ownership transfer, acceptance, credential rotation and audit semantics are not implemented. |
| LCM-092-05 | High | No database-enforced installation-owner/child-owner invariant exists because installation parent model is absent. |
| LCM-092-06 | High | Physical deletion is constrained by RESTRICT foreign keys and append-only evidence; no approved archival/purge workflow exists. |
| LCM-092-07 | Medium | Reinstall, clone, child detach/reattach and installation recovery semantics are not represented in the current v1 schema. |
| LCM-092-08 | Medium | Existing child-scoped command, heartbeat, process-generation and audit records provide a useful foundation and should remain child-scoped after parent installation is introduced. |
| LCM-092-09 | Medium | Lifecycle concurrency requires a parent-first global lock order and explicit race tests before implementation. |

## 14. Verification limits

- Reviewed branch source and migrations only.
- No code or migration changed.
- No database queried or modified.
- No tests, typecheck, build, CI, deployment or VPS actions run.
- No live installation or multi-server Agent was available to inspect.
- The previously identified missing pairing-challenge Store method remains outside this audit's implementation scope and must be fixed before treating pairing creation as operational.

## Final decision

**The current Community Agent implementation is not ready for multi-server installation lifecycle or safe decommissioning.** Its existing one-server ownership and child command/audit records are a useful v1 foundation, but the approved topology requires a distinct installation parent, installation-scoped identity/credentials, database-enforced owner binding, child authorization, staged decommissioning, transfer/re-enrollment semantics and explicit recovery behavior.

Do not implement destructive deletion or ownership transfer as a quick owner API patch. First finalize the parent/child identity model and migration-history reconciliation, then implement lifecycle transitions and concurrency tests in separate reviewed steps.
