# Community Agent Recovery, Re-enrollment & Compromised Host Replacement Audit

**Audit:** 096  
**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Branch:** `fix/community-agent-owner-api`  
**Status:** source-backed recovery/security audit; target contract only.  
**Scope:** Agent credential/key loss, intact-host recovery, VPS loss/replacement, suspected host compromise, clone/image identity reset, re-enrollment, child reassignment and post-restore reconciliation.  
**No implementation claim:** no runtime code, SQL migration, tests, database, CI configuration, deployment or VPS state was changed or exercised.

## 1. Executive decision

The reviewed branch implements v1 one-server enrollment with a server-scoped bearer credential. Migration 069 adds immutable idempotency bindings that allow safe retry of the same enrollment request after a lost HTTP response. This is **not** a host-recovery or re-enrollment protocol.

The approved target remains one logical Community Agent installation per VPS/host managing multiple independently scoped child game-server instances. V2 installation identity, parent/child attachment, installation-scoped credentials and DPoP key binding are architectural targets, not implemented features in the reviewed branch.

**Recovery principle:** recover service state and ownership history; do not recover or reactivate a lost/compromised secret by guessing, copying a digest, restoring a stale snapshot or reusing a cloned identity. If private-key continuity cannot be proven, create a fresh installation identity through an owner-authorized recovery/re-enrollment flow. Preserve existing child-server IDs and history where safe, but never transfer control to a replacement host until the old installation is durably blocked and its process/command state is reconciled.

## 2. Evidence reviewed

Current branch:
- `src/community-agent-http-handler.ts`
- `src/postgres-community-agent-store.ts`
- `src/community-server-owner-http-handler.ts`
- `migrations/055_community_agent_control_plane.sql`
- `migrations/068_community_agent_credential_lifecycle.sql`
- `migrations/069_community_agent_enrollment_recovery.sql`

Architecture:
- Audit 091 — backup, disaster recovery, data retention and business continuity.
- Audit 092 — installation lifecycle, multi-server ownership and decommissioning.
- Audit 093 — v2 installation enrollment and identity binding.
- Audit 094 — child attachment/detachment and ownership invariant.
- Audit 095 — installation disable, revocation and credential/key rotation.
- Audits 080–082 — DPoP and Agent protocol/replay requirements.

A search for the earlier referenced filename `079-community-agent-installation-identity-key-protection-clone-recovery-audit.md` returned NOT_FOUND on this branch. This audit does not assume that document exists or use it as evidence.

No live VPS, Agent filesystem, private key, production database, backup archive, provider control plane or running game process was inspected.

## 3. Current implementation facts

### 3.1 V1 enrollment and retry

The v1 handler accepts `protocolVersion: "1"`, a pairing code, UUID enrollment idempotency key and client-generated `psza_` credential. It resolves the pairing code to a single `community_servers` row and a credential directly bound to that child server.

Migration 069 creates immutable enrollment recovery bindings. The record binds the enrollment idempotency key to the pairing challenge/code digest, credential digest, resulting server ID and credential ID. Its foreign keys use `ON DELETE RESTRICT`; comments describe the binding as immutable.

The Store checks an existing idempotency record before attempting challenge redemption. Exact retry can return the original enrollment result while the stored credential/server remain active; a changed token digest conflicts; a superseded/revoked result is not silently reactivated. The pairing challenge is single-use and consumed transactionally.

This protects the uncertain-response case for the **same enrollment attempt**. It does not create a new enrollment after the old host loses its secret, and it does not recover plaintext credentials from their digests.

### 3.2 Current credential recovery boundary

The Agent credential is stored as a SHA-256 digest in PostgreSQL. The plaintext token is supplied by the client and is not reconstructible from the digest. The reviewed v1 flow has no installation public-key record, private-key storage mechanism, DPoP proof or host recovery attestation.

The owner API has per-child credential revoke and rotate operations. It has no installation recovery, installation re-enrollment, host replacement, clone quarantine or child reassignment endpoint.

### 3.3 Host-side durability is not demonstrated

Audit 091 reports that the reviewed Agent transport does not implement a durable local vault/private-key store or complete local command-journal recovery. The repository does not establish a tested VPS image-cloning reset hook, host replacement runbook or recovery drill.

A PostgreSQL restore does not restore a host's private key, plaintext credential, local files, process supervisor state or game-server data. Conversely, restoring a host snapshot does not establish that Backend credential/revocation state is current.

## 4. Recovery classes and required policy

Recovery must classify the incident before choosing an action.

| Case | Secret continuity | Required disposition |
|---|---|---|
| Agent process restart; protected key/credential intact | Proven locally | Resume after Backend identity/status reconciliation |
| Host reboot or OS update; protected secret intact | Proven locally | Resume with fresh proof; verify process generations |
| Backend response lost during enrollment | Exact pending tuple intact | Retry same idempotency tuple with fresh DPoP proof in v2; v1 exact retry only |
| Agent data directory lost; private key unavailable | Not proven | Disable/revoke old identity; fresh re-enrollment |
| VPS lost or provider instance replaced | Not proven unless protected key is securely recoverable | Treat as new host; block old identity and reconcile children |
| Host suspected compromised | Untrusted, even if key files remain | Emergency disable/revoke; do not perform graceful rotation using potentially compromised key |
| Disk/image cloned | Identity may be duplicated | Quarantine clone; reset identity before any network enrollment |
| Database restored from stale backup | Backend security state may be stale | Keep Agent ingress blocked until revocation/command reconciliation |
| Private key backed up but backup custody/integrity uncertain | Not proven | Prefer fresh identity; do not import uncertain key |
| Child game-server files restored independently | Agent identity unaffected only if verified | Reconcile child data/process state separately from Agent identity |

Do not classify a host as recovered solely because it has the same IP address, hostname, provider instance label, disk image or owner account. Software-generated IDs do not prove physical VPS continuity.

## 5. Target recovery architecture

V2 should maintain separate records for:
- installation identity and lifecycle;
- active and historical credential/key versions;
- owner-authorized recovery operation;
- recovery challenge and one-time proof;
- old installation revocation/disable event;
- replacement installation enrollment;
- child attachment history;
- per-child process generation and command reconciliation;
- recovery idempotency and immutable audit evidence.

Recovery must not overwrite the original installation identity or erase its revocation history. A replacement VPS normally receives a **new installation ID and new key pair**. A verified in-place restoration may retain the same installation ID only when the existing private key remains protected, unique and demonstrably under owner control, and the Backend's current lifecycle state authorizes its use.

The recovery workflow must never infer installation ownership from a caller-supplied owner ID. Owner authorization comes from an authenticated session and a persisted, one-time recovery authorization bound to the exact installation and requested operation.

## 6. Recovery flows

### 6.1 Intact host, protected key available

1. Agent starts in a restricted recovery mode; it does not immediately poll child commands.
2. Agent loads the protected installation key and credential from the approved local secret store.
3. Agent obtains a fresh Backend challenge/nonce and creates a fresh DPoP proof with a new `jti`.
4. Backend verifies signature, thumbprint, credential version, nonce policy, replay ledger and installation lifecycle state.
5. Backend reconciles the installation's attached children, current process generations, pending commands and last durable heartbeat/sequence.
6. Agent reports observed process/supervisor state for each child without executing queued commands.
7. Backend records the recovery result and only then permits normal operations for children whose attachment and execution state are safe.

If the Backend state is unavailable or ambiguous, remain blocked. A successful cryptographic proof establishes key possession, not that the host is uncompromised or that child processes match Backend state.

### 6.2 Lost credential/private key, host data directory lost

1. Owner authenticates through the normal owner session and completes CSRF protections.
2. Owner selects the existing installation and explicitly declares the old secret unavailable.
3. Backend immediately disables the old installation identity and invalidates all active credentials/key bindings. If the old installation is already revoked, preserve that terminal state.
4. Backend records an immutable recovery operation and a one-time owner-bound recovery challenge with expiry and scope.
5. Owner provisions a replacement Agent on a trusted host.
6. Replacement Agent generates a fresh installation ID, ES256/P-256 key pair and high-entropy credential locally; it persists a protected pending record before enrollment.
7. Replacement proves possession of the new key and redeems the owner-bound recovery authorization.
8. Backend creates a new installation identity, linked to the prior installation by an immutable `replacesInstallationId`/recovery relation, not by reactivating the old identity.
9. Each child is reviewed and attached through the explicit audited child-transfer/reassignment protocol only after old-process fencing and command reconciliation.
10. Owner verifies the inventory and process state before normal command execution is enabled.

The new installation must not inherit old private keys, bearer tokens, DPoP thumbprints, nonce/replay state or installation credential IDs. It may receive authorized child management scope only through explicit attachment records.

### 6.3 VPS replacement after provider/host loss

Treat replacement as a new installation unless a documented protected-key continuity procedure proves otherwise.

- Block the old installation before attaching children to the replacement.
- Do not assume the provider has destroyed the old disk/VM; if uncertain, treat the old host as potentially still running.
- Preserve old installation metadata, key thumbprints, credentials, process generations, command journal and audit history.
- Mark old host/process state as unverified until independent evidence is available.
- Do not reassign a child with delivered/accepted/running commands until its old execution state is reconciled or explicitly quarantined.
- Create the new installation with a new ID and key pair.
- Attach each eligible child using owner authorization, ownership equality checks, a durable idempotency key and the attach contract in audit 094.
- Record the old/new installation relationship and per-child transfer decision.

A replacement host must not be allowed to claim all children merely by presenting the same owner account or a copied server label.

### 6.4 Suspected or confirmed host compromise

Use emergency containment, not graceful key rotation.

1. Owner/operator invokes installation emergency disable through a trusted control plane.
2. Backend commits the durable parent deny state and invalidates all installation credentials/key versions.
3. Reject heartbeat, poll, ACK, result, child attach/detach and owner command execution under the compromised installation.
4. Preserve security logs, Backend audit, host/provider evidence and relevant timestamps.
5. Treat all private keys and local credentials on the host as compromised; do not copy them to a replacement.
6. Determine whether the old host can be isolated or destroyed through the provider/owner's infrastructure controls. Backend revocation alone does not stop operating-system processes.
7. Reconcile every child's commands and process generations; unknown outcomes remain unknown.
8. Rebuild a clean host from trusted artifacts; rotate unrelated secrets that may have been exposed.
9. Enroll a new installation identity and reattach children only after the old host is fenced and ownership is verified.
10. Record incident closure, residual uncertainty and any child that remains quarantined.

If the database is unavailable, Backend cannot confirm durable revocation. Use a separately documented ingress/network containment action where available, but do not report that database revocation committed.

## 7. Clone and image identity safety

A VPS template or disk image must be treated as containing potentially clonable state until a first-boot identity-reset mechanism is implemented and tested.

Before an image is captured for redistribution or cloned:
- stop the Agent;
- remove or invalidate installation private key and plaintext credential from the image;
- remove pending enrollment/recovery secrets and one-time pairing codes;
- clear local process-generation identity and host-specific command-delivery state;
- preserve only non-secret software/configuration defaults;
- ensure first boot creates a fresh installation ID and key pair;
- require owner pairing/enrollment before any child control-plane connection;
- prevent game-server child IDs or old Agent credentials from being auto-attached.

At first boot:
- detect an uninitialized or clone-reset state;
- create a new cryptographic identity locally;
- persist it with restrictive filesystem permissions and the platform's secret-protection facility;
- refuse to start normal Agent operations while identity enrollment is pending;
- never fall back to a baked-in token, default key, shared image credential or copied installation ID.

Clone detection is a safety mechanism, not proof of physical uniqueness. If two hosts present the same installation identity or key, Backend should detect conflicting proof/sequence/process-generation behavior, deny ambiguous operations and quarantine the identity pending owner resolution. Do not automatically pick one host as canonical.

The exact secret-store implementation must be selected for supported Linux x86_64 and Windows x64 environments and validated against the actual Agent runtime. This audit does not assume a particular TPM, HSM, cloud metadata service or hardware attestation capability.

## 8. Child-server continuity and reassignment

A child server identity is not the same thing as an Agent host identity. Recovery should preserve the existing `communityServerId` when the logical game-server record remains the same, while changing its installation attachment only through the audited transition.

Before reattachment:
- verify the authenticated owner still owns the child;
- verify the new installation belongs to the same owner;
- verify the child has no active attachment elsewhere;
- freeze new owner commands;
- retire/fence the old process generation;
- reconcile queued and in-flight commands;
- cancel queued commands as not started;
- classify delivered/accepted/running commands as execution-unknown unless authoritative terminal evidence exists;
- ensure the old installation cannot poll, ACK, report results or execute further commands for the child;
- preserve old attachment, credential and audit history;
- create a new attachment with its own immutable idempotency binding.

If the old host is unreachable and its ability to execute is not disproven, quarantine the child. Reattachment may be allowed only under a separately approved risk-acceptance procedure that documents potential duplicate process execution and prevents the Backend from authorizing both installations. Do not make this an automatic timeout-based transition.

Game-server data recovery (maps, configs, player state, files and backups) is a separate owner/VPS responsibility. A new Agent identity does not prove that game-server files are current or consistent.

## 9. Enrollment and recovery idempotency

Keep these identifiers separate:
- original enrollment idempotency key;
- recovery-operation idempotency key;
- one-time owner recovery challenge;
- installation ID;
- credential/key version;
- DPoP `jti`;
- per-child attach/detach/transfer idempotency key;
- per-child command idempotency key.

A recovery request fingerprint should bind at minimum:
- prior installation ID;
- owner account derived from authenticated session;
- recovery reason/class;
- new installation ID;
- new key thumbprint;
- credential digest/fingerprint;
- exact child scope requested for reassignment;
- operation idempotency key.

Rules:
1. Exact retry returns the original durable recovery result.
2. Reuse of an idempotency key with any changed binding returns conflict.
3. A consumed recovery challenge cannot authorize another installation.
4. A revoked installation is never reactivated by enrollment retry.
5. A new installation identity cannot silently inherit child attachment scope.
6. Lost response after commit is recovered using the exact pending tuple and fresh proof from the new key.
7. If the replacement loses its private key after Backend commit, it requires another owner-authorized recovery; Backend cannot reconstruct it from a public key/thumbprint or digest.
8. Retries use fresh DPoP proofs and fresh `jti` values; do not replay a signed JWT.
9. Challenge expiry, nonce semantics, clock skew and multi-replica replay storage must follow the DPoP policy in audits 080/081.

## 10. Security and transaction invariants

- Parent installation lifecycle is checked in the same transaction as every child operation.
- Owner identity comes from authenticated session/challenge state, never request body.
- New installation key is proven before it is accepted as active.
- Old installation disable/revocation is durable before child reassignment.
- No private key or plaintext credential is stored in Backend, logs, audit payloads or distributable images.
- Old installation IDs, credentials, key thumbprints and revocation history remain immutable evidence.
- Child owner must equal installation owner at PostgreSQL boundary.
- One child has at most one active installation attachment.
- A stale installation cannot operate a detached/reassigned child.
- A stale process generation cannot execute commands after reattachment.
- Installation credential validity and child authorization are independent checks.
- No automatic command replay occurs after restore/recovery.
- No stale snapshot can reactivate a revoked credential or consumed recovery challenge.

Use the parent-first global lock order from audits 093–095, after validating actual PostgreSQL behavior:
1. installation parent;
2. affected child rows in deterministic UUID order;
3. installation credential/key lifecycle rows;
4. v1 child credential rows only for compatibility;
5. process-generation and command rows;
6. recovery/attachment/idempotency/outbox records in the finalized order;
7. append-only audit inserts.

Current v1 child-first lock paths must be coordinated before mixed v1/v2 operations are enabled. Do not introduce recovery transactions that acquire child then parent while other lifecycle operations acquire parent then child.

## 11. Backup and restore integration

Recovery must begin with Agent ingress blocked or in fail-closed maintenance mode.

After PostgreSQL restore:
1. Restore into an isolated PostgreSQL 19 instance and validate archive/checksum and migration ledger.
2. Reconcile all revocations, rotations, installation states, pairing challenge consumption/revocation, recovery challenges and child attachments against authoritative post-backup evidence.
3. Identify credentials that may have been revoked after the snapshot.
4. Identify nonterminal commands and process generations at the recovery point.
5. Compare Backend state with each surviving Agent's protected local identity and supervisor state.
6. Require fresh proof of possession; never recover private keys from PostgreSQL.
7. Re-enroll identities whose continuity cannot be established.
8. Quarantine children whose old execution state cannot be established.
9. Enable ingress only after every required security invariant is verified and the recovery decision is audited.

If post-backup revocation evidence is missing, prefer revoke/re-enroll over trusting the restored active state. Audit 091's existing disposable CI restore check does not prove this full procedure has been tested.

## 12. Operational runbook and evidence

Required incident record:
- incident/recovery ID and classification;
- owner/operator and authorization evidence;
- prior and replacement installation IDs;
- credential/key version IDs and public thumbprints (never secret material);
- disable/revoke commit time and result;
- host/provider instance identifiers as evidence, not as cryptographic identity;
- affected child IDs and old/new attachment IDs;
- command IDs and outcome classifications;
- process-generation IDs and host-state verification;
- backup/restore point and migration ledger;
- recovery challenge and idempotency identifiers;
- unresolved uncertainty, quarantine decisions and approvals;
- final ingress re-enable decision.

Metrics/alerts:
- installations in recovery/disabled/revoked/quarantined state;
- age and count of pending recovery operations;
- duplicate installation ID/thumbprint observations;
- failed/expired recovery challenges;
- child reassignment blocked by unresolved execution;
- children awaiting host/process reconciliation;
- stale credential/old key proof rejection;
- recovery worker/outbox backlog;
- restore gate duration and failed invariant checks.

Do not log pairing codes, recovery secrets, private keys, bearer credentials, DPoP JWTs, cookies, Authorization headers or full request bodies.

## 13. Required tests before production

### Enrollment and retry
- exact retry after response loss returns the original installation/credential identifiers;
- altered request under the same idempotency key conflicts;
- consumed challenge cannot enroll a second installation;
- revoked/superseded enrollment never becomes active through retry;
- concurrent exact retries create one durable identity.

### Host loss and replacement
- old installation is denied before replacement child attachment;
- new host receives a new installation ID and key;
- owner cannot attach another account's child;
- old host reconnect after replacement remains denied;
- replacement crash before/after Backend commit is safely recoverable;
- lost replacement private key requires a new recovery operation;
- no child is attached to two active installations.

### Compromise and clone
- emergency disable works when old Agent key is unavailable;
- compromised old key cannot rotate itself back into active state;
- clone first boot resets identity before network access;
- two cloned hosts using the same identity are quarantined;
- baked-in credentials/default keys are rejected by image validation;
- clone cannot inherit child authorization or command journal.

### Commands and process fencing
- queued command is cancelled as not started;
- delivered/accepted/running command becomes execution-unknown absent authoritative terminal evidence;
- stale process generation cannot ACK/result after reattachment;
- unreachable old host leaves child quarantined;
- no automatic replay after host or DB restore.

### PostgreSQL 19 concurrency and DR
- recovery vs installation revoke/disable;
- recovery vs attach/detach;
- concurrent recovery retries;
- two children locked in deterministic order;
- crash after old disable but before all child attachments;
- restore from before/after disable and key rotation;
- replayed recovery challenge across Backend replicas;
- stale database snapshot cannot restore an old active identity;
- migration-ledger compatibility across supported historical snapshots.

## 14. Migration and rollout guardrails

- This audit approves no migration SQL.
- Reconcile migration history/checksums and obtain read-only ledger snapshots before schema work.
- Preserve migration 069 enrollment idempotency records and their restrictive FK semantics.
- Introduce recovery tables/challenges additively only after the installation parent/key model is finalized.
- Backfill one installation per existing v1 server only as the explicit compatibility mapping; do not infer common physical hosts.
- Keep v1 credentials server-scoped; never synthesize a private key from a bearer-token digest.
- Implement clone reset and protected local secret persistence before distributing install images.
- Implement durable child reconciliation and observability before enabling automatic reassignment.
- Keep recovery/reenrollment behind feature flags until race, crash, clone and restore tests pass.
- Do not expose Server Manager recovery controls before Backend lifecycle and authorization are implemented.

## 15. Findings

| ID | Severity | Finding |
|---|---|---|
| REC-096-01 | Critical | Current v1 enrollment idempotency supports retry of the same request, not recovery after host/secret loss. |
| REC-096-02 | Critical | Backend stores credential digests and cannot reconstruct lost plaintext credentials or private keys. |
| REC-096-03 | Critical | No v2 installation recovery/re-enrollment or host-replacement endpoint/protocol exists in the reviewed branch. |
| REC-096-04 | Critical | No tested Agent host secret vault, clone-reset mechanism or recovery runbook is demonstrated. |
| REC-096-05 | Critical | Replacement must not receive child control until the old installation is durably blocked and child execution is fenced/reconciled. |
| REC-096-06 | High | Stale database restore can resurrect pre-revocation state without an external reconciliation gate. |
| REC-096-07 | High | Cloned images can duplicate software identity unless secrets and installation IDs are reset before first boot. |
| REC-096-08 | High | Child reassignment must preserve child identity/history and require explicit owner authorization and attachment idempotency. |
| REC-096-09 | High | Host compromise requires emergency disable and clean re-enrollment; graceful rotation through a possibly compromised key is unsafe. |
| REC-096-10 | Medium | Recovery evidence, quarantine metrics, incident runbooks and production recovery drills are not demonstrated. |

## 16. Verification limits

- Confirmed the 096 target path did not exist in the reviewed branch before creation.
- Reviewed current v1 enrollment/authentication Store and handler, migrations 055/068/069, and audits 091–095 plus v2 identity/attachment contracts.
- The previously referenced audit 079 filename was not found at the queried path; no claim is made about its contents or existence elsewhere.
- No runtime code or SQL changed.
- No database, backup, VPS, Agent filesystem or provider control plane was accessed.
- No tests, typecheck, build, CI, deployment, host replacement or recovery drill was run.
- No real v2 installation recovery or multi-child host replacement exists in the reviewed implementation to exercise.
- This is a source-backed design audit, not production-readiness certification.

## Final decision

**The current branch supports exact retry of an existing v1 enrollment, but not host recovery, secret-loss re-enrollment, clone-safe identity reset or compromised-host replacement.** V2 must introduce owner-authorized recovery challenges, fresh installation identity and key proof, permanent invalidation of lost/compromised identities, durable child fencing/reconciliation, explicit child reattachment and a fail-closed restore gate. Keep the old host and affected children blocked or quarantined whenever identity continuity or process execution cannot be established. Never recover secrets from digests, reactivate revoked identities, or treat a replacement VPS as the same installation merely because its owner or address is unchanged.
