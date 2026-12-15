# Research 037 — Admission Idempotency, Reservation State Machine and Transactional Recovery

**Project:** Plague-Strike Zombie (PSZ)  
**Status:** source-backed design proposal; documentation only  
**Branch / PR:** `research/steamworks-backend-scope-audit`, PR #5  
**Date:** 15 December 2026  
**Source baseline:** Research branch head `fb684a5e7ffffe0b83e232b48733629230f311f3`  
**Related:** Research 032, 033, 034, 035, 036; `src/postgres-admission-store.ts`; `src/reservation-issuer.ts`; `src/admission.ts`; migrations 001, 002 and 004

## 1. Executive finding

The backend already has a useful atomic **redemption** operation: the reservation state transition and insertion of a consumed grant ID occur in one PostgreSQL transaction. That protects the current consume path against concurrent redemption across server processes, subject to the stated database constraints.

The **issuance** path is not equivalently idempotent or recoverable.

Current `createReservation` performs one INSERT and relies on a unique index for `allocation_request_id`. It does not persist an issuance-attempt record, a request fingerprint, a grant ID before consumption, or a recoverable response. The issuer signs a fresh token before calling `createReservation`. If the reservation insert commits but the HTTP response is lost, the caller cannot retrieve the original token. A retry creates new reservation/grant IDs, then collides on the existing allocation request ID and receives only `allocation_request_conflict`.

**Key distinction:** uniqueness prevents a duplicate row; it does not make the operation idempotently recoverable.

This document proposes a durable issuance-attempt state machine, stable identifiers, lease/fencing for concurrent workers, atomic finalization, encrypted response recovery and a separate atomic redemption transition.

## 2. Exact current source and schema behavior

Inspected:
- `src/reservation-issuer.ts`
- `src/postgres-admission-store.ts`
- `src/admission.ts`
- `src/postgres-match-allocation-store.ts`
- `migrations/001_admission_store.sql`
- `migrations/002_reservation_allocation_request.sql`
- `migrations/004_match_allocations.sql`
- Research 036 and the preceding admission architecture/research records.

### 2.1 Current reservation creation

`createReservation` issues one INSERT into `admission_reservations` with:
- reservation ID;
- allocation request ID;
- canonical account ID;
- match ID;
- server instance ID;
- expiry.

The migration adds a partial unique index on non-null `allocation_request_id`. On that specific unique constraint, the adapter returns `allocation_request_conflict`; it does not load or return an existing reservation.

The current reservation table has states `reserved`, `consumed`, `cancelled`, `expired`. It has no issuance-attempt key, request fingerprint, grant ID for a pending grant, worker lease, retry count, encrypted response or durable issuance status.

### 2.2 Current issuer ordering

`createReservation` in `src/reservation-issuer.ts` currently:
1. creates fresh reservation and grant UUIDs;
2. builds the grant claims;
3. signs the token;
4. inserts the reservation;
5. returns the token only if persistence succeeds.

Signing before persistence avoids returning a token when the insert fails. But the token itself is not persisted in a recoverable form. A process crash or response loss after a successful insert leaves a valid reserved row whose exact grant cannot be recovered by a retry.

The current allocation request ID is functioning as a uniqueness guard, not a complete player-request idempotency protocol. One allocation may need several distinct issuance attempts over its lifecycle (e.g. expired/consumed grant replacement under explicit policy), so allocation identity and player request idempotency should not be conflated.

### 2.3 Current redemption transaction

`PostgresAdmissionStore.consumeGrant`:
1. opens a PostgreSQL transaction;
2. conditionally updates the matching reservation from `reserved` to `consumed`, requiring matching reservation/account/match/server and unexpired reservation using the database clock;
3. inserts the grant `jti` into `consumed_admission_grants`;
4. commits both changes together.

If the reservation update affects no row, it queries the existing reservation and distinguishes mismatch, already-consumed and expired. If insertion of a unique consumed-grant record conflicts, it rolls back the reservation transition and reports already consumed. Other failures roll back and propagate.

The schema makes `jti` the primary key and `reservation_id` unique in `consumed_admission_grants`. This gives global uniqueness for a grant ID and at most one consumed grant record per reservation, across processes sharing the same PostgreSQL database.

This does not yet prove connection-attempt binding, Dedicated Server workload authentication, server-generation fencing or player socket ownership. Those remain separate trust-boundary requirements from Research 032/036.

### 2.4 Additional source-level limitation

The current `PostgresMatchAllocationStore.createAllocation` expires old rows and inserts a new allocation using separate pool queries, not one explicit transaction. The partial unique index prevents two active rows, but the expiry update and insert are not one atomic state transition. This should be corrected in the allocator workstream; the issuance design must still revalidate allocation under transaction/lock before finalization.

## 3. Required guarantees

The future implementation must guarantee:

1. **Same request, same outcome:** the same account + idempotency key + semantic request fingerprint resolves to one issuance attempt.
2. **Key misuse rejection:** reuse of a key with a different fingerprint is rejected, never silently treated as the original request.
3. **At most one canonical grant:** concurrent API instances cannot create multiple simultaneously usable grants for one attempt.
4. **Response-loss recovery:** after a successful durable commit, a retry can retrieve the exact same still-valid response.
5. **No premature disclosure:** no grant is returned before reservation and recoverable response state are committed.
6. **Fenced workers:** a worker whose lease has been superseded cannot finalize an attempt.
7. **Allocation freshness:** finalization verifies that the same allocation, server process generation and eligibility state remain valid.
8. **Atomic redemption:** a grant is consumed at most once globally, and reservation transition plus replay record remain atomic.
9. **Database time authority:** expiry/lease decisions use PostgreSQL time, not untrusted client time.
10. **Secret minimization:** raw session tokens, platform tickets, private signing keys and unencrypted grants are never stored in ordinary plaintext operational columns or logs.

## 4. Proposed data model

Do not overload `allocation_request_id` as the player's idempotency key. Introduce a dedicated issuance-attempt entity, e.g. `admission_issuance_attempts`.

Illustrative logical fields (not a ready-to-run migration):

| Field | Purpose |
|---|---|
| `attempt_id` | Stable server-generated primary identifier |
| `account_id` | Canonical account from authenticated PSZ session |
| `idempotency_key_hash` | Keyed digest of client-supplied high-entropy key |
| `request_fingerprint` | Digest of canonical semantic inputs, not secrets |
| `allocation_request_id` | Trusted allocator reference |
| `match_id`, `server_instance_id` | Snapshot of trusted allocation |
| `server_generation` | Fencing/process generation, once registry supports it |
| `reservation_id`, `grant_id` | Stable identifiers generated once per attempt |
| `state` | State machine below |
| `lease_owner`, `lease_until`, `lease_version` | Worker ownership and fencing |
| `grant_expires_at` | Grant/reservation expiry |
| `encrypted_response` | Envelope-encrypted exact response needed for retry recovery |
| `encryption_key_version` | Key reference/version for decryption/rotation |
| `created_at`, `updated_at`, `completed_at` | Database-clock audit timestamps |
| `last_error_code` | Sanitized machine-readable failure category |

Recommended uniqueness:
- unique `(account_id, idempotency_key_hash)`;
- unique `reservation_id`;
- unique `grant_id`;
- foreign key from reservation to issuance attempt, or an equivalent strict relationship;
- constraints that require `encrypted_response` and `grant_expires_at` for `issued` state;
- constraints that prevent terminal states from returning to active processing without an explicit new attempt.

The key hash should use a server-held pepper/HMAC, not plain SHA-256, so a database-only leak does not expose low-entropy client keys. Require a cryptographically random idempotency key with sufficient entropy; enforce a strict encoding and length limit.

The request fingerprint should cover the normalized semantic request and trusted values fixed at attempt creation (e.g. authenticated account, selected allocation reference, protocol version and provider identity reference). It must exclude raw credentials and should not include transient network headers. A client must not be allowed to choose account, match, server or provider subject through this fingerprint.

## 5. Proposed state machine

```text
                 +----------------+
                 |    created     |
                 +-------+--------+
                         |
                         v
                 +----------------+
          +----->|   processing   |<-----+
          |      +---+--------+---+      |
          |          |        |          |
   lease expired     |        | retryable failure
   + fenced claim    |        v          |
          |          |   +---------+     |
          +----------+   | retryable|----+
                         +---------+
                            |
              sign + atomic durable finalize
                            |
                            v
                      +-----------+
                      |   issued  |
                      +-----+-----+
                            |
                atomic Dedicated Server redemption
                            |
                            v
                      +-----------+
                      | consumed  |
                      +-----------+

Terminal alternatives: cancelled, expired, failed_permanent
```

State meanings:
- `created`: attempt identity and request fingerprint persisted; no worker owns it yet.
- `processing`: a worker holds a time-limited lease and fencing version.
- `retryable`: recoverable dependency/worker failure; can be claimed after backoff.
- `issued`: reservation and encrypted exact response committed; grant may be returned while unexpired and unconsumed.
- `consumed`: grant redemption committed atomically.
- `cancelled`: allocation/player/match policy explicitly cancelled the attempt.
- `expired`: grant/attempt expired by database time.
- `failed_permanent`: non-retryable policy outcome, e.g. idempotency key reused with a different fingerprint (the conflict response itself should not mutate the original attempt).

Transitions must be explicit and checked with conditional UPDATEs. Do not let application code freely set arbitrary state strings.

## 6. Issuance protocol: transaction boundaries

Do not hold a PostgreSQL transaction open while calling an external KMS/HSM signing service or other network dependency. Use short transactions and a fenced worker protocol.

### Phase A — register or retrieve the attempt

In one short transaction:
1. authenticate the player session before entering this workflow;
2. derive account ID from the session;
3. validate the idempotency key format and entropy contract;
4. canonicalize allowed request semantics and calculate request fingerprint;
5. insert `created` attempt using unique account/key-hash constraint;
6. on conflict, lock/read existing attempt:
   - fingerprint differs → return `IDEMPOTENCY_KEY_REUSED`;
   - state `issued` and still valid → decrypt and return the exact stored response;
   - state `consumed` → return an already-used outcome; never mint a replacement under the same key;
   - state `cancelled`, `expired` or `failed_permanent` → return terminal result;
   - state `processing` with valid lease → return a bounded retry/pending response, not a second grant;
   - expired lease or `retryable` → claim it with an atomic lease update and increment `lease_version`.

A conflict lookup must use the unique constraint as the serialization point. Avoid a check-then-insert race.

### Phase B — claim and snapshot trusted authority

The worker claims the attempt with:
- a unique lease owner/worker ID;
- lease expiry based on `clock_timestamp()`;
- monotonically increasing `lease_version` (fencing token);
- stable attempt, reservation and grant IDs.

In a short transaction, read/lock the authoritative allocation and verify:
- account and roster membership;
- allocation still active;
- match remains joinable;
- server readiness and endpoint publication;
- server instance and process generation;
- build/protocol compatibility;
- reservation/capacity policy.

Persist the trusted allocation snapshot and stable IDs on the attempt. If authority changes later, finalization must fail rather than silently issue against a stale snapshot.

### Phase C — sign outside the database transaction

Build the grant claims from the persisted attempt snapshot. Use the stable `grant_id` as `jti`, stable reservation ID and exact account/match/server/provider/protocol binding.

Call the configured signer outside the DB transaction. The signer must enforce a pinned algorithm/key policy and expose a key version/KID. The signing private key remains in KMS/HSM or an equivalent managed secret boundary.

If the worker crashes here, no grant has been disclosed and no reservation has been finalized. A later worker may claim the expired lease and sign again with the same stable claim identifiers. Only one worker may win finalization.

### Phase D — atomically finalize issuance

In one PostgreSQL transaction:
1. lock the issuance attempt;
2. require state `processing`, matching lease owner and exact `lease_version`, and an unexpired lease;
3. revalidate the allocation snapshot and process generation under the required row locks/authority checks;
4. insert the reservation with the stable reservation ID and trusted allocation/account fields;
5. persist the encrypted exact response and key version;
6. set state to `issued`, record grant expiry and completion timestamp;
7. commit.

The reservation insert and issuance-attempt transition must commit together. A uniqueness conflict is not a success; inspect and reconcile the exact attempt/constraint rather than translating every unique violation into one generic status.

Only after commit may the API return the grant.

### Phase E — recover a lost response

If the commit succeeded but the HTTP response was lost:
- the client retries with the same idempotency key;
- the backend authenticates the session again;
- it finds the same attempt and verifies the same fingerprint;
- if state is `issued`, unexpired and unconsumed, it decrypts and returns the exact stored response;
- it does not create another reservation or grant.

If the stored response cannot be decrypted because the key is unavailable, fail closed and alert. Do not mint a new grant automatically while an old issued grant may still be valid.

## 7. Exact response recovery and encryption

The response contains a bearer-like admission grant. Storing it as plaintext in the database increases the impact of a database read compromise.

Preferred proposal:
- envelope-encrypt the exact serialized response using a managed KMS key;
- store ciphertext, nonce/tag, key version and minimal non-secret metadata;
- restrict decrypt permission to the admission API runtime identity;
- use authenticated encryption and bind ciphertext to immutable attempt ID/account ID as associated data;
- never log plaintext or ciphertext in application logs;
- rotate wrapping keys while retaining controlled decrypt access to historical versions until records expire.

Alternative: persist enough immutable claims and use a signing system that formally guarantees byte-identical deterministic output for the same claims/key. Do not assume ECDSA/JWS signatures will be byte-identical unless the exact implementation and algorithm contract prove it. Even with deterministic signing, recovery must use the same key version and exact protected header/serialization.

The encrypted response should be deleted or cryptographically erased after the grant is consumed/expired and the operational recovery window ends, subject to audit/retention requirements. Keep non-secret attempt metadata for abuse investigation and metrics.

## 8. Redemption state machine and transaction invariants

Keep redemption separate from issuance. The Dedicated Server (or trusted redemption service) first authenticates its own workload identity and validates the signed grant. Only then may it invoke the atomic store operation.

The database transaction must enforce:
- reservation ID exists;
- account, match, server instance and process generation match the trusted server context;
- reservation state is `reserved`;
- reservation has not expired according to database time;
- grant `jti` has never been consumed;
- reservation is transitioned and `jti` consumption record inserted in one transaction;
- at most one concurrent redemption succeeds across all instances.

The existing implementation atomically changes reservation state and inserts a unique `jti` record. Future schema should also bind the reservation to issuance attempt and, when implemented, server generation. It should validate that the grant expiry does not exceed the reservation expiry, and ideally that the supplied grant ID is the one registered for that reservation/attempt.

A consumed grant must never be reset to `reserved`. A reconnect is a separate product/session policy and must not be implemented by replaying the one-time admission token.

## 9. Expiry, cancellation and cleanup

Use PostgreSQL `clock_timestamp()` for lease and reservation validity decisions. App-server wall clocks may be monitored, but must not decide whether a reservation is valid.

Recommended policies:
- grant expiry and reservation expiry are the same authoritative instant unless a documented reason requires a stricter reservation cutoff;
- an issued but unconsumed grant becomes `expired` after expiry;
- allocation cancellation, server termination, match cancellation or process-generation replacement invalidates outstanding grants by cancelling their reservations/attempts;
- cleanup workers batch and bound work; they must not delete active/issued records just because a timestamp is old without checking state;
- consumed `jti` records must be retained at least until every associated grant is certainly expired plus the maximum accepted clock skew and operational replay window;
- if long-term replay prevention is required, retain a compact tombstone longer than the full encrypted response;
- cleanup must be idempotent and safe under multiple workers.

Do not infer a universal retention duration without operational/legal requirements. Set it from grant TTL, maximum clock skew, incident response needs and database retention policy.

## 10. Failure matrix

| Failure point | Durable state | Safe retry behavior |
|---|---|---|
| Before attempt insert | None | New request creates attempt |
| Attempt inserted, before worker claim | `created` | Claim same attempt |
| Worker crashes during validation | `processing` lease | Reclaim after lease expiry with higher fencing version |
| Signer fails before producing token | `processing/retryable` | Retry with same stable IDs |
| Worker crashes after signing, before finalize | No issued reservation/response | Reclaim and sign again; prior token was never disclosed |
| Finalization transaction rolls back | No issued reservation | Retry finalization after revalidation |
| Finalization commits, response lost | `issued` + encrypted response + reservation | Return exact same response |
| Two API workers finalize concurrently | One matching lease version can commit | Other worker is fenced out |
| Allocation changes before finalization | Attempt snapshot stale | Cancel/retry only through a new authorized attempt |
| Grant expires before retry | `expired` | Do not return; require a new explicit attempt under policy |
| Grant consumed before retry | `consumed` | Do not reissue under same key |
| KMS decrypt unavailable on retry | `issued` remains durable | Fail closed; alert; no automatic new grant |
| Redemption DB transaction fails | Transaction rolled back | Server may retry same redemption under connection-attempt policy |
| Redemption commit succeeds, ack lost | `consumed` | Replay rejected; recovery must use server-side connection/session reconciliation, not grant reuse |

## 11. Concurrency and isolation requirements

At minimum:
- unique account/idempotency-key-hash constraint;
- conditional lease claim with incrementing fencing version;
- compare-and-set finalization against exact lease owner/version;
- row locks or serializable-equivalent protection for allocation/attempt state;
- one transaction for reservation insertion plus `issued` state/ciphertext persistence;
- one transaction for reservation consumption plus unique `jti` insertion;
- no reliance on process-local mutexes;
- tests with multiple independent PostgreSQL connections and multiple API worker processes.

Use short lock durations and consistent lock ordering (attempt → allocation → reservation) to reduce deadlocks. Retry PostgreSQL serialization/deadlock errors only through bounded, idempotent transaction retries. Do not retry arbitrary errors indefinitely.

## 12. Proposed error/result contract

The HTTP layer should map internal states to stable, non-sensitive outcomes, for example:
- `ADMISSION_ISSUED` — new or recovered identical still-valid response;
- `ADMISSION_PENDING` — same request is being processed; client may retry after bounded backoff with the same key;
- `IDEMPOTENCY_KEY_REUSED` — same key, different fingerprint;
- `NO_ACTIVE_ALLOCATION`;
- `SERVER_NOT_READY`;
- `ADMISSION_EXPIRED`;
- `ADMISSION_ALREADY_USED`;
- `ADMISSION_CANCELLED`;
- `ADMISSION_TEMPORARILY_UNAVAILABLE`.

Do not reveal whether a different PSZ account owns an allocation or reservation. Avoid exposing database constraint names, SQL errors, KMS details, worker IDs or lease versions to the client.

## 13. Required tests

### Idempotency
- same account/key/fingerprint submitted sequentially returns the same reservation and exact same grant;
- same key with different fingerprint is rejected;
- same key used by different accounts produces separate scoped attempts;
- malformed, low-entropy, oversized and duplicate idempotency headers are rejected;
- allocation request ID is not treated as the player idempotency key.

### Concurrency and fencing
- dozens of simultaneous requests across multiple API processes create one attempt;
- only one worker can claim a live attempt;
- expired lease can be reclaimed with higher lease version;
- old worker cannot finalize after a new worker claims the attempt;
- concurrent finalization cannot create two reservations or two issued responses;
- deadlock/serialization retry is bounded and safe.

### Crash and response loss
- crash before attempt creation;
- crash after attempt creation;
- crash after lease claim;
- signer failure;
- crash after sign but before finalize;
- DB failure during finalization;
- commit succeeds but HTTP response is dropped;
- API restarts and returns exact original grant;
- KMS decrypt outage fails closed without minting a replacement;
- retry after grant expiry or consumption does not return a usable grant.

### Redemption
- simultaneous redemption from two servers: at most one success;
- duplicate `jti` for another reservation rejected;
- same reservation with different `jti` rejected;
- wrong account/match/server/process generation rejected;
- expired/cancelled reservation rejected using DB time;
- DB failure rolls back both reservation state and consumed-grant record;
- commit succeeds but acknowledgement is lost: duplicate grant remains rejected.

### Data protection and operations
- no raw player token, platform ticket, private key or plaintext grant in logs;
- encrypted response is bound to attempt/account through AEAD associated data;
- key rotation can decrypt still-live records under controlled policy;
- cleanup never removes live reservations or replay tombstones prematurely;
- metrics cover pending age, lease recovery, idempotent replay, fingerprint conflict, signer/KMS errors, finalization rollback, expired grants and redemption replay.

## 14. Implementation sequence and boundaries

Recommended implementation order after explicit engineering approval:
1. Add issuance-attempt domain types and pure state transition validation.
2. Design and review a new additive PostgreSQL migration; do not rewrite historical migrations.
3. Implement atomic create-or-load and lease-claim store methods.
4. Implement stable ID allocation and trusted allocation snapshot/fencing.
5. Implement signer integration and encrypted exact-response storage.
6. Implement atomic finalize and retry recovery.
7. Connect the session-authenticated HTTP route from Research 036.
8. Extend redemption to bind attempt/grant/server generation while preserving atomic consume.
9. Add multi-connection PostgreSQL concurrency/crash-recovery tests.
10. Integrate the actual Dedicated Server workload identity and UE 5.8 connection-attempt binding.

No implementation step should begin until the route/auth contract, idempotency-key format, key-management design, allocation fencing fields and retention policy are approved.

## 15. Decisions intentionally left open

- Exact idempotency key transport: dedicated header versus strict request field. A dedicated header is preferred because the body can remain empty.
- Required entropy/encoding and client generation API for the idempotency key.
- KMS/HSM provider and envelope-encryption key lifecycle.
- Lease duration, heartbeat/renewal and maximum attempt retry count, based on measured signer/DB latency.
- Whether a retry after consumption returns a generic already-used result or a separate server-side session recovery flow.
- Retention periods for encrypted response, attempt metadata and consumed-grant tombstones.
- Exact allocation row/process-generation model needed for fencing.
- Whether cancellation cascades immediately from match/server/allocation state to pending admission attempts.

## 16. Change scope and verification status

This is a documentation-only research record. It does not modify TypeScript runtime code, tests, SQL migrations, API routes, secrets, provider accounts, cloud infrastructure or UE project/builds.

The conclusions above are grounded in the inspected repository source and migrations. No production PostgreSQL deployment, multi-process load test, KMS/HSM integration or UE 5.8 Dedicated Server redemption test was performed.

## Conclusion

The current database already prevents a reservation from being consumed twice through its atomic redemption transaction. The missing property is recoverable idempotent **issuance**.

The recommended architecture gives every player attempt a durable identity, uses leases and fencing to control concurrent workers, persists the reservation and encrypted exact response atomically, and returns the same grant after response loss. Redemption remains a separate one-time atomic state transition.

The central invariant is: **one authenticated player attempt produces at most one canonical issued grant; after commit, every valid retry recovers that exact grant, and after consumption no retry can make it usable again.**
