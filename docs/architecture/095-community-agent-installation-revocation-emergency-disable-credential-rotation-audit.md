# Community Agent Installation Revocation, Emergency Disable & Credential Rotation Audit

**Audit:** 095  
**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Branch:** `fix/community-agent-owner-api`  
**Status:** source-backed lifecycle/security audit; target contract only.  
**Scope:** installation-wide emergency disable, installation credential and DPoP key rotation, revocation propagation to child servers, in-flight command handling, recovery and incident evidence.  
**No implementation claim:** no runtime code, SQL migration, tests, database, CI configuration, deployment or VPS state was changed or exercised.

## 1. Executive decision

The reviewed branch implements only v1 server-scoped bearer credentials. Owner revoke/rotate operations target one `communityServerId`; there is no installation parent, installation credential, DPoP key binding, installation-wide disable state or child fan-out operation.

The approved target topology remains one logical Community Agent installation per VPS/host, managing multiple independently scoped child game servers.

**Target decision:** installation disable/revocation is a parent-level security boundary. Once an installation is disabled, no child operation authenticated by that installation may proceed. Child commands, process generations and audit history remain child-scoped and must be reconciled individually. Revoking an installation credential does not prove that game processes on the VPS have stopped.

Emergency disable must be fast, durable, idempotent and fail-closed. Credential/key rotation is a separate controlled transition and must not silently reactivate a disabled or revoked installation.

## 2. Evidence reviewed

Current branch source:
- `src/community-agent-http-handler.ts`
- `src/postgres-community-agent-store.ts`
- `src/community-server-owner-http-handler.ts`
- `migrations/055_community_agent_control_plane.sql`
- `migrations/068_community_agent_credential_lifecycle.sql`
- `migrations/069_community_agent_enrollment_recovery.sql`

Architecture records:
- Audit 080 — DPoP v2 design.
- Audit 081 — DPoP cryptographic conformance and replay protection.
- Audit 083 — schema/migration reconciliation.
- Audit 087 — owner API authorization and race audit.
- Audit 088 — credential authentication/revocation race audit.
- Audit 090 — observability, security logging and incident response.
- Audit 091 — backup, disaster recovery and retention.
- Audit 092 — installation lifecycle and decommissioning.
- Audit 093 — v2 enrollment and identity binding.
- Audit 094 — child attachment/detachment and ownership invariant.

No live database, Agent installation, VPS or game-server process was inspected. All current-state statements below refer to the checked branch source and migrations.

## 3. Current implementation facts

### 3.1 V1 is server-scoped

The Agent handler resolves a bearer token to `{ communityServerId, credentialId }`. Its v1 routes cover pairing, enrollment, heartbeat, command poll, ACK and result. There is no installation identity or parent principal in the handler.

Migration 055 defines:
- `community_servers` with owner and per-server `revoked_at`;
- `community_agent_credentials` with a direct FK to one `community_servers` row;
- a partial unique index for one active credential per server;
- child-scoped commands and append-only audit events.

The current schema has no installation table, installation credential, DPoP public-key binding or installation-level disabled/revoked state.

### 3.2 Existing owner revoke is one-child credential revoke

The owner API exposes:
- `POST /v1/community-servers/{id}/agent-credential/revoke`;
- `POST /v1/community-servers/{id}/agent-credential/rotate`.

The Store locks the owned server row, revokes that server's active credential and cancels that server's active commands in one transaction. Queued commands become cancelled with a not-started outcome; delivered/accepted/running commands are recorded with execution outcome unknown. An append-only child audit event records credential revocation/rotation.

This is not an installation-wide emergency disable. It does not iterate over or disable sibling servers because the parent/child installation relationship does not exist.

### 3.3 Existing rotation is bearer-token rotation, not DPoP key rotation

Current v1 rotation accepts a client-generated `psza_` token, stores its SHA-256 digest, records an idempotency binding and revokes the prior server credential. It does not rotate a private key, public JWK, JWK thumbprint, DPoP nonce state or installation identity.

Do not describe the existing endpoint as DPoP key rotation or as a v2 installation rotation mechanism.

### 3.4 Current race controls are child-scoped

Heartbeat, poll, ACK/result and owner revoke/rotate use child-server row locking and credential rechecks. Store comments document a server → credential → command order. The future v2 parent-first lock order from audits 093/094 is not implemented. Mixing the current child-first path with new parent-first lifecycle operations without coordinated refactoring risks deadlocks and inconsistent revocation boundaries.

## 4. Target installation lifecycle state machine

The installation must have an explicit persisted lifecycle state. Suggested states:

| State | Meaning | Agent operations |
|---|---|---|
| `pending_enrollment` | Pairing started; enrollment not committed | Enrollment only |
| `active` | Enrolled and authorized | Permitted child operations |
| `disable_requested` | Owner/operator requested emergency freeze; transaction/propagation in progress | Reject new child mutations |
| `disabled` | Durable deny state committed; installation can be investigated/recovered by policy | Reject all Agent operations |
| `rotation_pending` | New key/credential staged; old identity still governed by explicit policy | Only rotation protocol |
| `revoked` | Identity permanently invalidated | Reject all Agent operations; no in-place reactivation |
| `decommissioned` | Installation lifecycle closed and host removal/recovery completed or explicitly documented | Reject all operations |

A separate `compromised` incident flag or reason may be useful, but it must not create a bypass around `disabled`/`revoked`.

Allowed transitions:
- pending_enrollment → active;
- active → disable_requested → disabled;
- active → rotation_pending → active, only after successful proof and atomic key promotion;
- active → revoked;
- disabled → active only through an explicit owner-authorized recovery procedure after security review and fresh identity proof;
- disabled → revoked;
- disabled/revoked → decommissioned under the documented decommission policy.

Forbidden:
- revoked → active;
- decommissioned → active;
- failed/expired rotation automatically restores a revoked old key;
- retry of an old enrollment or rotation idempotency key reactivates an identity;
- ordinary heartbeat or successful DPoP proof clears disabled state.

The exact state names can be refined during schema design; the monotonic security semantics are mandatory.

## 5. Installation-wide emergency disable contract

Proposed owner route (illustrative; exact route naming requires API convention approval):

`POST /v2/community-agent/installations/{installationId}/disable`

A corresponding owner-controlled recovery/re-enable action must be separate and more restrictive. An Agent-originated request may report suspected compromise but must never disable or re-enable another owner's installation without authenticated owner/operator authorization.

### 5.1 Authorization and confirmation

- Authenticate the owner session.
- Verify CSRF/Origin for cookie-authenticated state-changing requests.
- Resolve installation ownership from the database; never accept owner ID as authority from the body.
- Require explicit confirmation and an idempotency key.
- Rate-limit by account and trusted client identity.
- Record actor, reason code, request/correlation ID and timestamp without recording secrets.
- For emergency disable, do not require possession of the possibly compromised Agent key.

An operator/admin emergency path, if introduced, must use a distinct privileged role, strong authentication, reason code, approval/audit policy and narrowly scoped permissions. It must not be exposed through the ordinary owner API.

### 5.2 Atomic disable boundary

The installation parent row is the serialization point. In one transaction:
1. Lock the installation row.
2. Verify owner and current lifecycle state.
3. Change state to `disable_requested` or directly to the durable deny state if the operation is designed as one atomic transaction.
4. Revoke or invalidate all active installation credentials/key bindings.
5. Persist the idempotency result and immutable installation security event.
6. Enumerate/lock affected child rows in deterministic UUID order.
7. Freeze each child against new Agent operations and new owner commands.
8. Cancel child queued commands as not started.
9. Mark delivered/accepted/running commands as execution-unknown unless an authoritative terminal result already committed.
10. Retire/fence each child's current process generation according to the selected process-fencing contract.
11. Append child audit events and a parent-level lifecycle event.
12. Commit.

If the number of children makes a single transaction operationally unsafe, use a durable parent deny flag as the immediate security boundary, then an idempotent transactional outbox/job to reconcile each child. In that design:
- parent state must be committed before the HTTP success response;
- every Agent request must check parent state transactionally before child mutation;
- child fan-out must be resumable and observable;
- the API response must distinguish `disabled` from `child_reconciliation_pending`;
- the system must never report all children reconciled until every child has a durable outcome.

Do not use an in-memory loop as the only record of fan-out progress.

### 5.3 Immediate deny semantics

After the parent deny state commits:
- authentication may reject installation credentials before processing any child request;
- heartbeat, poll, ACK and result are rejected;
- child attachment changes and owner commands are rejected;
- credential rotation cannot reactivate the installation;
- cached installation membership/authorization must not be trusted without checking current lifecycle state;
- failure to read authoritative installation state returns unavailable/deny, never allow.

The security guarantee is that Backend authorization is disabled. It does not guarantee physical shutdown of game processes on the VPS.

## 6. Child command and process reconciliation

Every attached child must receive a durable outcome as part of disable processing.

| Child state at disable | Required treatment |
|---|---|
| Queued command | Cancel as `not_started` |
| Delivered command | Cancel/close as `execution_unknown` unless authoritative evidence proves not started |
| Accepted command | Mark `execution_unknown` unless terminal result already committed |
| Running command | Mark `execution_unknown`; do not infer process stop |
| Succeeded/failed/rejected/expired/cancelled | Preserve terminal state and history |
| Active process generation | Retire/fence in Backend; physical process state remains unverified until independently confirmed |

A process-generation retirement is a Backend authorization fence. It is not a remote kill signal and does not prove that an operating-system process exited.

If a host is reachable, a separately authenticated emergency-stop acknowledgement may provide evidence, but:
- it must be bound to the installation identity and child/process generation;
- it must be idempotent;
- it must not authorize further ordinary Agent actions;
- it must not be trusted as proof of shutdown unless the Agent implementation provides a defined, verifiable process supervisor result.

If the host is unreachable, preserve `execution_unknown` and `host_state_unverified`. Do not auto-requeue commands or attach the child to another installation until audit 094's detach/recovery fence is satisfied.

## 7. Credential and DPoP key rotation contract

V2 installation rotation must treat the installation credential and asymmetric key as a coupled security identity, but preserve their distinct roles:
- credential authenticates the installation access token;
- DPoP key proves possession and binds the request to the installation identity;
- Backend stores token digest and public JWK/thumbprint metadata only;
- private key remains on the VPS in protected storage.

Proposed owner route:

`POST /v2/community-agent/installations/{installationId}/credentials/rotate`

The route is a design proposal, not implemented.

### 7.1 Rotation protocol

1. Owner authenticates and is authorized for the active installation.
2. Agent generates a new ES256/P-256 key pair and a new high-entropy credential locally.
3. Agent durably stores a pending rotation record before sending any request.
4. Backend issues/validates a one-time rotation challenge bound to installation, owner-authorized rotation request, current key thumbprint and expiry.
5. Agent proves possession of the current key and the proposed new key. The new public JWK is validated and thumbprint computed by Backend.
6. Backend validates the new credential digest and immutable idempotency binding.
7. In one transaction, lock parent installation, verify current state/key version, persist new key/credential binding, supersede old key/credential, record rotation event and commit.
8. Agent verifies the response identifiers/thumbprint and durably promotes pending local key/credential.
9. Agent deletes old private key/credential only after durable promotion and protocol completion.

Rotation must not send private key material to Backend. The response must not echo plaintext credential.

### 7.2 Old-key overlap policy

Default policy should be **no general dual-active window** after the rotation commit: the old key/credential is rejected for ordinary API operations as soon as the new binding is committed.

A short staged pre-commit phase may accept proof from the old key only for the rotation protocol. It must not allow old and new credentials to independently perform heartbeat, poll or command operations after cutover.

If operational requirements demand a bounded overlap, it must be explicit:
- fixed short expiry;
- old key restricted to rotation completion/recovery endpoints;
- no ordinary child operations under the old key;
- one active current key version after cutover;
- replay protection shared across Backend replicas;
- audit event for overlap start/end;
- no extension by retry.

Do not silently permit indefinite dual credentials.

### 7.3 Lost response and retry

- Same idempotency key + same installation + same old/new thumbprints + same credential digest/fingerprint returns the original result.
- Same key with any changed value returns conflict.
- Retry uses a fresh DPoP proof with a new `jti`; it does not replay the same signed JWT.
- If Backend committed but response was lost, the Agent must recover using the exact pending tuple and the documented recovery proof.
- If Agent loses the new private key after Backend commit, the old key must not be reactivated automatically. Owner performs emergency disable and fresh re-enrollment/recovery.
- If the new key cannot be proven before commit, old key remains active unless an explicit compromise response has separately disabled it.
- If rotation is initiated because the old key is suspected compromised, disable first; do not rely on a graceful rotation that requires trusting the compromised key.

## 8. Revocation semantics

Distinguish these operations:

| Operation | Scope | Reversible? | Effect |
|---|---|---|---|
| Disable | Entire installation | Policy-controlled recovery only | Deny all Agent operations |
| Revoke installation credential | One credential/key version | No | Credential cannot authenticate |
| Revoke installation | Entire installation identity | No in-place reactivation | Permanently invalidate installation identity |
| Rotate credential/key | One active installation identity | Superseded key not restored | Replace identity binding |
| Revoke child credential (v1) | One child server | No; new credential is separate | Existing v1 token rejected |
| Revoke/decommission child | One child | Separate lifecycle policy | Child operations blocked; parent may remain active |

Installation revocation must:
- invalidate all active installation credential/key bindings;
- prevent new child attachment and all child operations;
- trigger durable child command/process reconciliation;
- preserve parent/child history and audit;
- require a new installation identity for re-enrollment after permanent revocation;
- never delete child servers merely because their Agent installation was revoked.

A single child credential revoke must not revoke the whole installation. Conversely, installation disable/revocation must block every child, even if a child-level credential appears active.

## 9. Concurrency, transactions and lock order

The approved target order from audits 093/094 is:
1. installation parent;
2. affected child rows in deterministic UUID order;
3. installation credential/key rows;
4. child credential rows for v1 compatibility only;
5. process-generation and command rows;
6. lifecycle/idempotency/outbox rows in the finalized order;
7. append-only audit inserts.

This is a target to validate against actual PostgreSQL FK/unique-index behavior, not a claim about the current branch.

Critical compatibility gap: current v1 Store paths lock child server first. Before v2 parent-level disable is enabled, refactor or isolate shared lifecycle paths so no transaction can hold a child lock and then wait for parent while another holds parent and waits for child.

Required PostgreSQL 19 concurrency tests:
- installation disable vs heartbeat on every child;
- disable vs poll/ACK/result;
- disable vs owner command creation;
- disable vs child attach/detach;
- disable vs credential rotation;
- installation revoke vs concurrent exact retry;
- two simultaneous disable requests with same/different idempotency keys;
- parent disable while a child is being attached;
- parent disable while two children are locked in opposite order;
- credential rotation vs emergency disable;
- key rotation vs replayed DPoP `jti`;
- API replica sees disable committed by another replica;
- database/network failure during child fan-out;
- crash after parent deny commit but before all child events;
- restart/retry of partially completed fan-out;
- stale Agent token after disable/revocation;
- restore from a backup that predates disable/revocation.

The expected result for every race is one serializable lifecycle outcome, no child operation authorized after the parent deny boundary, and no loss of command/audit evidence.

## 10. Idempotency and durable propagation

Use separate idempotency namespaces:
- disable request;
- permanent installation revocation;
- installation credential/key rotation;
- per-child reconciliation/fencing task;
- child detach/decommission.

Do not reuse DPoP `jti` as an operation idempotency key. Do not reuse enrollment idempotency for rotation.

For fan-out processing, use a durable outbox or child reconciliation table with:
- installation ID;
- child ID;
- lifecycle operation ID;
- intended action;
- immutable request fingerprint;
- attempt count and next-attempt metadata;
- terminal result and safe reason code;
- created/updated/completed timestamps.

The outbox must be inserted in the same transaction as the parent deny state. Workers must claim work transactionally, use idempotent child transitions, and tolerate duplicate delivery. A worker crash must not make the parent active again.

If the database is unavailable, the Backend cannot confirm a durable disable. Return service unavailable and alert operators; do not claim success. A separate emergency network-level ingress block can be an operational containment measure, but it must be documented as distinct from database lifecycle revocation.

## 11. Audit, observability and incident response

Parent-level append-only security events should cover:
- installation.disable_requested;
- installation.disabled;
- installation.disable_reconciliation_started/completed/failed;
- installation.credential_rotated;
- installation.key_rotated;
- installation.credential_revoked;
- installation.revoked;
- installation.recovery_approved/rejected;
- installation.decommissioned.

Child audit events should record:
- child blocked by parent disable;
- command cancellation/outcome classification;
- process-generation retirement;
- child reconciliation result;
- detach/quarantine if required.

Each event should include stable opaque IDs, actor type/account where appropriate, request/correlation ID, reason code, state transition, timestamp and result. Never log raw tokens, DPoP JWTs, private keys, pairing codes, cookies, Authorization headers, credential digests or request bodies.

Required bounded metrics/alerts:
- active/disabled/revoked installation counts;
- time from disable request to durable deny commit;
- number and age of unreconciled child tasks;
- children blocked by parent state;
- active key version and rotation failures (without key material);
- stale credential/old-key rejection rate;
- disable/rotation transaction failures and deadlocks;
- commands left execution-unknown;
- database/outbox worker backlog and oldest age.

A security incident runbook must identify who can disable, how to verify denial, how to preserve host/database evidence, how to reconcile child processes and how to re-enroll safely. Observability gaps from audit 090 remain open until implemented and exercised.

## 12. Backup and disaster recovery interaction

A restored snapshot can predate an installation disable, credential rotation or revocation. Therefore:
- Agent ingress must remain disabled or fail closed after restore until identity state is reconciled;
- compare restored installation/key/credential state with authoritative post-backup revocation evidence;
- never trust a restored active credential merely because its digest exists;
- reconcile every child command and process generation;
- if later disable/revoke evidence is unavailable, revoke/re-enroll affected identities rather than silently restoring access;
- never reconstruct private keys from database state;
- record recovery decisions and missing evidence.

The backup/restore checks described in audit 091 do not prove this installation-wide recovery path has been tested.

## 13. Migration and rollout guardrails

- No migration SQL is approved by this audit.
- Reconcile migration history/checksums first (audits 072/083).
- Add installation lifecycle and key/credential version state through an additive, staged migration only after read-only ledger snapshots from every supported database.
- Backfill one installation per existing v1 server only as the explicit compatibility mapping; do not infer shared hosts.
- Keep v1 credentials server-scoped and retain the existing per-child revoke/rotate behavior during compatibility.
- Do not convert bearer tokens into DPoP keys.
- Enforce parent-state checks in the database transaction for every v2 child operation.
- Deploy durable outbox and monitoring before enabling asynchronous child fan-out.
- Feature-flag installation disable/rotation until PostgreSQL 19 race, crash and restore tests pass.
- Do not expose Server Manager controls before Backend authorization and recovery semantics are implemented.

## 14. Findings

| ID | Severity | Finding |
|---|---|---|
| REV-095-01 | Critical | Current branch has no installation identity or installation-wide disable/revocation state. |
| REV-095-02 | Critical | Existing revoke/rotate endpoints operate on one child server and cannot disable all children of one Agent installation. |
| REV-095-03 | Critical | Current v1 bearer credential rotation is not DPoP key rotation and must not be treated as v2 identity rotation. |
| REV-095-04 | Critical | Every child Agent operation must check parent installation state transactionally; a cached or preflight-only check permits revocation races. |
| REV-095-05 | High | Installation disable must durably block all children before reporting success; multi-child fan-out needs a transaction or durable outbox. |
| REV-095-06 | High | Current child-first locks conflict with the target parent-first order; mixed v1/v2 lifecycle paths require coordinated refactoring. |
| REV-095-07 | High | Backend credential revocation cannot prove remote game-process termination; command/process outcomes must preserve uncertainty. |
| REV-095-08 | High | Rotation needs two-key proof, immutable idempotency, replay protection and atomic key-version promotion; no such path exists in v1. |
| REV-095-09 | High | Restoring a stale backup can resurrect pre-revocation state unless Agent ingress remains blocked pending reconciliation. |
| REV-095-10 | Medium | Installation-level security events, child reconciliation metrics and emergency runbooks remain design requirements, not demonstrated operational capabilities. |

## 15. Verification limits

- Confirmed the 095 target file did not exist in the reviewed branch before creation.
- Reviewed current v1 Agent/owner handlers, Store revoke/rotate transactions, relevant migrations and architecture audits.
- No runtime code or SQL changed.
- No database queried or modified.
- No tests, typecheck, build, CI, deployment or VPS actions were run.
- No installation-wide disable, v2 key rotation or multi-child reconciliation implementation exists in the reviewed branch to exercise.
- This is a source-backed design audit, not production-readiness certification.

## Final decision

**The current branch supports per-server v1 credential revoke/rotate only. It does not support installation-wide emergency disable or DPoP key rotation.** V2 must introduce a parent-level deny state checked by every child operation, durable and idempotent child reconciliation, parent-first lock ordering, two-key proof for key rotation, and explicit recovery gates. Credential revocation blocks Backend authorization; it must never be represented as proof that remote game processes have stopped. Preserve v1 server-scoped behavior until the v2 lifecycle is implemented and tested.
