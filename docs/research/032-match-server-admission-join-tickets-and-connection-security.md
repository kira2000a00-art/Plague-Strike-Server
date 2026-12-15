# Research 032 — Match Server Admission, Join Tickets and Connection Security

**Project:** Plague-Strike Zombie (PSZ)  
**Status:** source-backed architecture/security audit and implementation contract; no runtime changes in this document  
**Repository baseline:** `research/steamworks-backend-scope-audit`, PR #5  
**Engine baseline:** Unreal Engine 5.8 (fixed; no version change)  
**Hosting model:** PSZ-authoritative matchmaking and allocation; official Dedicated Servers only; no player-hosted or P2P fallback  
**Platforms:** Windows PC, Android and iOS; one canonical PSZ account, provider-specific identity proofs  
**Related research:** 009, 016, 026, 028, 029, 031  
**External documentation checked:** 15 December 2026

## 1. Executive summary

Research 032 audits the final trust boundary between a player who has been assigned to a match and the exact official Dedicated Server that accepts the connection.

The repository already contains meaningful admission primitives. This audit therefore does **not** propose replacing them with a second token system. It records the actual implementation and identifies the missing composition between:

1. canonical PSZ account authentication;
2. finalized PSZ match roster and allocation;
3. signed, short-lived admission grant;
4. the exact server process and connection attempt;
5. one-time, shared-state redemption;
6. Unreal Engine player login and gameplay admission.

The central invariant is:

> A network endpoint is only a route to a process. A valid platform identity is only proof of an account identity. A signed PSZ grant is only authorization data. The official server may admit a player only when all three are independently bound to the current canonical account, match, allocation, server instance and live connection attempt.

### Findings at a glance

- **Existing backend primitives:** ES256/JWS admission-grant issuer and verifier; strict claim parsing; provider-neutral admission service; PostgreSQL reservation and consumed-grant store; trusted service HMAC gateway; Steam ticket verifier and PSZ session/authentication modules.
- **Important existing protections:** explicit algorithm, issuer, audience and protected token type; maximum grant lifetime; account/provider-subject/match/server checks; unique `jti`; transactional reservation consumption; database-clock expiry checks; fail-closed behavior in the admission service.
- **Critical integration gap:** the inspected `createPostgresApiRuntime` and HTTP router do not compose the admission issuer, verifier, PostgreSQL admission store, trusted reservation gateway or a player-facing reservation/admission route. The inspected server startup does not initialize an admission endpoint.
- **Critical game integration gap:** no UE 5.8 Dedicated Server admission verifier, Steam Game Server validation integration, connection challenge binding, encrypted grant delivery, or pre-PlayerState admission gate is present in this backend repository.
- **Operational gap:** production signing-key custody/key-ring rotation, deployed database, reservation cancellation/expiry worker, server-process generation/fencing, authenticated server enrollment, and end-to-end admission observability are not established by this audit.
- **Identity gap:** current runtime wires Steam account authentication and Steam account linking only. The mobile Apple/Google identity verifiers and EOS Connect verifier are not wired into the inspected runtime. Do not treat the existing provider union type as proof that those platforms are implemented.

This is a design and source audit, not a claim that players can currently join official matches through this flow.

## 2. Scope and trust model

The audited path starts after matchmaking has frozen the roster and Research 031's allocation orchestrator has assigned one server instance. It ends when the Unreal Dedicated Server either rejects the pending connection or creates an authenticated gameplay participant.

The following authorities remain separate:

| Decision/data | Authority | Must not be trusted as authority |
|---|---|---|
| Canonical PSZ account | PSZ account/authentication backend | Client-supplied account ID, nickname, SteamID/EOS PUID string |
| External identity proof | Provider verifier on trusted backend or dedicated server | Client assertion that a provider login succeeded |
| Match roster and slot | PSZ matchmaking/match state | Provider session, lobby membership, client payload |
| Allocation and target server | PSZ allocation orchestrator | IP address, port, provider resource ID by itself |
| Server process identity | PSZ server registry plus authenticated enrollment/fencing | Process-supplied instance ID alone |
| Admission grant | PSZ signing authority | Client-generated JWT or unsigned URL option |
| One-time redemption | Shared authoritative backend store | Per-process in-memory replay cache |
| Live gameplay state | UE Dedicated Server | Client movement, inventory, team or PlayerState claims |

A Steam Game Server ID, EOS Product User ID, provider server resource ID, PSZ server-instance ID, PSZ match ID, allocation ID and player account ID are different identifiers. They must never be substituted for one another.

## 3. Actual repository implementation inspected

The following files were fetched from the current research branch and inspected directly.

### 3.1 Grant schema and admission orchestration

`src/admission.ts` defines:

- `AdmissionGrantClaims`: `iss`, `aud`, `sub`, `jti`, `iat`, `nbf`, `exp`, `match_id`, `server_instance_id`, `reservation_id`, `identity_provider`, `identity_subject`, and `protocol_version`.
- `AuthenticatedPlayerIdentity`: canonical PSZ account ID plus a provider and provider subject obtained from a trusted verifier.
- `AdmissionContext`: match ID, server-instance ID and authenticated identity.
- `AdmissionGrantVerifier`: a cryptographic verification seam.
- `AdmissionStore.consumeGrant`: an explicitly atomic shared-store contract.
- `createAdmissionService`: schema, issuer/audience, time, identity, match, server and reservation validation, with explicit fail-closed decisions.

The service rejects malformed or oversized tokens, verifier failures, invalid claims, issuer/audience mismatch, not-yet-valid or expired grants, excessive lifetime, identity mismatch, wrong match/server, already-consumed grants, reservation mismatch/expiry and store unavailability.

**Boundary:** the admission service itself does not implement JWT cryptography or a network route. Its interfaces do not prove that an Unreal connection supplied a trusted identity; the caller must supply a verified `AuthenticatedPlayerIdentity` and a server context derived from trusted server state.

### 3.2 JWS signing and verification

`src/jose-admission.ts` implements:

- JWS algorithm: `ES256`;
- protected type: `psz-admission+jwt`;
- private key import from PKCS#8 PEM;
- public key import from SPKI PEM;
- explicit algorithm allow-list, issuer, audience, protected type, required claims and clock tolerance;
- optional `kid` emission by the issuer.

The verifier uses a configured public key and does not resolve a key URL from token-controlled data.

**Not implemented by this adapter:** production key generation/custody, a verifier key ring, `kid`-based key selection, rotation/revocation orchestration, emergency key compromise response, or UE C++ verification. The presence of a `kid` header alone does not implement key rotation.

### 3.3 PostgreSQL reservation and one-time consumption

`migrations/001_admission_store.sql` creates:

- `admission_reservations`, binding reservation, account, match, server instance, state and expiry;
- `consumed_admission_grants`, with globally unique `jti` and unique reservation foreign key.

`migrations/002_reservation_allocation_request.sql` adds a unique allocation-request idempotency key.

`src/postgres-admission-store.ts` implements reservation creation and `consumeGrant` using one checked-out PostgreSQL connection and one transaction. It conditionally changes the exact reservation from `reserved` to `consumed`, checks expiry with `clock_timestamp()`, inserts the `jti`, and commits only if both steps succeed. A uniqueness conflict rolls back the reservation state change. The implementation therefore has a database-level cross-process replay barrier when all official admission attempts use the same authoritative PostgreSQL database.

The schema's unique reservation constraint means one reservation can be consumed only once. That is appropriate for the initial join grant, but it is not a reconnect protocol.

**Operational caveat:** the migration and adapter existing in source do not prove a production database has been deployed, backed up, monitored, or configured for multi-region consistency. The consumed-grant expiry index does not itself delete rows; retention cleanup must preserve replay protection for at least the entire period in which a token could still pass verifier time checks.

### 3.4 Reservation issuance and trusted resolver

`src/reservation-issuer.ts` creates separate reservation and grant IDs, binds the signed claims to the supplied identity and trusted allocation, enforces a configured lifetime between 1 and 300 seconds, signs before persistence, and returns the token only after reservation persistence succeeds.

`src/trusted-reservation-command.ts` accepts only a provider and raw platform proof, calls the configured provider verifier, resolves a canonical account from the verified provider subject, and loads an active allocation from a trusted allocation store. It rejects extra client-supplied account/match/server fields.

`src/reservation-issue-gateway.ts` requires the service principal permission `reservation:issue`, then invokes the trusted resolver and issuer. It uses the repository's HMAC service-request authenticator, which binds method, exact request target, timestamp, nonce and body digest and claims the nonce in a shared store.

**Important distinction:** this is an internal service-to-service gateway, not a public player HTTP endpoint. Its types and tests do not establish that an official matchmaking service currently calls it or that a player can retrieve a grant through the production API.

### 3.5 Runtime composition and routes

The inspected `src/postgres-api-runtime.ts` composes Steam auth, PSZ sessions, account linking, CSRF and rate limiting. The inspected `src/api-http-application.ts` exposes health, Steam auth, session and account-link route families. The inspected `src/server.ts` starts that API runtime.

The inspected runtime/router does not compose:

- `PostgresAdmissionStore`;
- the ES256 admission issuer/verifier;
- `createReservationIssuer`;
- `createTrustedReservationCommandResolver`;
- `createReservationIssueGateway`;
- an authenticated player reservation/admission route;
- a server-authenticated grant-redemption route;
- allocation/orchestrator or server-registry adapters.

This is the principal backend integration gap. Do not describe the current API as already issuing and redeeming official-match join tickets end to end.

### 3.6 Identity and provider coverage

Research 026 and the inspected runtime establish that the current runtime wires Steam ticket verification for PSZ login and Steam account linking. The runtime passes only the Steam verifier into the account-linking service and enables only the Steam provider there.

The admission type allows `steam`, `eos`, `apple` and `google`, but `src/trusted-reservation-command.ts` currently defines its supported proof providers as Steam and EOS. Its existence does not mean EOS is configured. The inspected runtime does not wire an EOS verifier, Apple verifier or Google verifier.

The canonical PSZ account remains the cross-platform authority. Steam OpenID, Steam Web API tickets, Steam Game Server session tickets, EOS Connect tokens, Apple identity proofs and Google identity proofs are distinct mechanisms with distinct audiences and verification rules. A proof intended for one service must not be reused as a credential for another service.

## 4. Token profiles: keep credentials separate

PSZ must maintain separate credential purposes and audiences.

| Credential | Issuer/authority | Consumer | Purpose |
|---|---|---|---|
| PSZ application session | PSZ auth backend | PSZ player-facing API | Authenticate account actions |
| Steam Web API ticket | Steam | PSZ backend Steam verifier | Verify Steam identity for backend login |
| Steam game-server session ticket | Steam | Steam Game Server auth interface | Verify Steam identity to a game server |
| EOS player credential | EOS/provider flow | Configured EOS Connect verifier | Verify an external identity/PUID |
| PSZ admission grant | PSZ admission signer | Exact PSZ Dedicated Server admission protocol | Authorize one roster slot on one match/server |
| PSZ server workload credential | PSZ control plane | PSZ server-control API | Authenticate the exact provisioned server process |
| Service HMAC credential | PSZ service identity | Internal backend gateway | Authorize a backend service request |

Do not use a Steam `GetAuthTicketForWebApi` ticket with Steam `BeginAuthSession`; Valve documents these as separate ticket APIs. Do not use a PSZ admission grant as a PSZ account session, Steam proof, EOS credential or server heartbeat token.

Do not put any of these credentials in a public URL, query string, analytics event, crash report or ordinary log. Do not embed the PSZ admission signing private key, Steam Publisher Web API key, EOS trusted-server secret or service HMAC secret in a public client build.

## 5. Recommended end-to-end admission protocol

The following is a target protocol contract, not a claim that the current runtime implements it.

### Phase A — account authentication

1. Client authenticates through a provider supported on its platform.
2. Trusted backend verifies the provider proof and resolves the provider subject to one canonical PSZ account.
3. Backend checks account state, global sanctions, session validity and any required ownership/entitlement policy.
4. The client receives a PSZ application session. This session is not itself a join grant.
5. The platform proof is not trusted merely because the client includes a provider name or subject in a later request.

### Phase B — match allocation and roster freeze

1. PSZ matchmaking freezes the match roster and each player's unique slot.
2. Research 031's allocation orchestrator obtains a provider resource and enrolls the intended PSZ server instance.
3. Backend verifies provider resource mapping, current server-instance identity, process generation/fencing value, build/protocol compatibility, region, readiness and capacity reservation.
4. The endpoint is published only after application readiness and allocation-to-server binding succeed.
5. Client cannot choose or override the match ID, allocation ID, server-instance ID, provider resource ID, IP address or port as authorization data.

### Phase C — grant issuance

1. An authenticated player requests admission for their current assigned match, or the trusted matchmaker triggers an equivalent account-bound issuance operation.
2. The backend resolves the canonical account from the authenticated PSZ session; it does not accept a client-supplied account ID as authority.
3. The backend loads the player's current roster slot and the active allocation from authoritative state.
4. It checks match state, slot state, sanctions, capacity reservation, server readiness, current server process generation, client/server build and protocol compatibility, and admission cutoff.
5. It creates a new reservation and a cryptographically random unique grant ID.
6. It signs a short-lived grant and persists the corresponding reservation before returning or delivering the grant.
7. Issuance is idempotent by a stable request ID. A retry must not create multiple active slots or leak a stale token. The current issuer returns a conflict for an already-used allocation request and does not securely recover/reissue the original token; a production API needs an explicit retry contract.

### Phase D — secure connection and server-side validation

1. Client connects only to the endpoint supplied by the PSZ allocation result.
2. Server begins in a **pending/untrusted** connection state. It must not create a gameplay-ready PlayerState, spawn a pawn, assign a team, consume inventory, count the player as active or expose match data yet.
3. Server establishes the selected authenticated encrypted transport/handshake before accepting the bearer grant. The exact Unreal 5.8 PacketHandler/NetDriver implementation and PC/mobile compatibility must be prototyped; do not invent a custom cryptographic handshake.
4. Client presents the grant through the protected admission channel, not through a public URL or plaintext connection option.
5. Server derives its own server-instance identity, process generation, allocation/match binding and build/protocol from authenticated local enrollment state. It does not trust client-supplied values for these fields.
6. The server validates the grant's signature, pinned algorithm, protected `typ`, issuer, exact audience, required claims, issue/not-before/expiry times, maximum lifetime, account, match, server instance, reservation and protocol/build constraints.
7. Server authenticates the client identity independently where the platform supports it. For Steam PC, the Steam Game Server authentication callback must complete successfully before the server treats the Steam identity as verified. For mobile, the backend-verified Apple/Google/EOS identity maps to the same canonical PSZ account; do not require an unavailable Steam client ticket.
8. The verified platform identity must match the grant's canonical account and provider binding. The Steam identity check and PSZ admission grant are two distinct gates.
9. Server asks the trusted PSZ backend to atomically redeem the grant/reservation, authenticated as the currently enrolled server process. The redemption request binds the grant ID, reservation, account, match, server instance, process generation and current connection attempt.
10. Backend checks the live allocation, roster slot, reservation, grant expiry, current server state/generation and sanction/admission policy, then atomically consumes the reservation and `jti`.
11. Only after a successful redemption does the server promote the pending connection to an admitted participant and create gameplay state.
12. Server emits a minimal admission audit event with correlation IDs and outcome; never log the raw grant or platform ticket.

### Phase E — cleanup and revocation

1. When a player disconnects, the server ends the provider auth session where applicable and updates match participation through an authenticated server event.
2. A consumed initial join grant remains consumed. It is not reset for reconnect.
3. Server drain, allocation replacement, match completion, global sanction, account compromise and process restart revoke or invalidate pending admission as policy requires.
4. Server restart creates a new process generation. Old grants and old server-process credentials must not silently authorize the replacement process.
5. Cleanup of expired reservations and consumed-grant records is a separate bounded maintenance job; it must not erase replay evidence prematurely.

## 6. Grant claim and validation contract

The current claim schema already includes the following fields. Preserve these semantics unless a later migration deliberately versions the protocol.

| Claim | Required validation |
|---|---|
| `iss` | Exact configured PSZ issuer; no token-controlled discovery |
| `aud` | Exact admission protocol/server audience; no cross-service reuse |
| `sub` | Canonical PSZ account ID from trusted account mapping |
| `jti` | Unique high-entropy grant identifier; globally one-time in shared store |
| `iat` | Valid integer Unix seconds; not implausibly in the future |
| `nbf` | Valid integer Unix seconds; reject before activation |
| `exp` | Strictly after now within bounded lifetime and reservation expiry |
| `match_id` | Exact current PSZ match |
| `server_instance_id` | Exact enrolled PSZ server instance |
| `reservation_id` | Exact active roster reservation |
| `identity_provider` | Provider that was actually verified |
| `identity_subject` | Exact provider subject from trusted verification, not a client assertion |
| `protocol_version` | Supported admission/game protocol version |

### Additional binding required before production

The current claim set does not include a process-generation/fencing value, a distinct allocation ID, a roster-slot ID, or a connection-attempt identifier. Research 031 defines allocation identity and fencing at the orchestration layer; Research 029 documents the current server-registry credential/process-generation gap.

Before production, decide whether to add versioned claims or enforce these values through a strongly authenticated backend redemption context. At minimum, redemption must verify:

- current allocation ID and allocation state;
- current server-instance ID;
- current process generation/fencing token;
- exact canonical account and roster slot;
- current match and admission state;
- exact connection-attempt binding or an equivalently strong replay/race control;
- grant and reservation expiry;
- current server build/protocol compatibility.

Do not silently reinterpret the existing `server_instance_id` as a process-generation identifier. A long-lived server instance can host successive process generations.

### Time and lifetime policy

The current issuer permits a configured lifetime up to 300 seconds; the repository's tests and docs use shorter illustrative values such as 90 or 120 seconds. This audit does not select a production TTL. Set it from measured queue-to-connect latency, cold-start timing, mobile resume behavior and clock-skew measurements.

Use backend/database time for reservation deadlines and atomic redemption. Keep verifier clock tolerance narrow and bounded. Require `exp` to be no later than the reservation expiry and allocation admission deadline. Never let a client-supplied timestamp extend a grant.

## 7. Replay, theft and connection-race controls

A signed JWT is not automatically one-time. Signature validation proves integrity and issuer possession of the signing key; it does not by itself prove that the token has not already been redeemed.

Required controls:

- unique `jti` enforced by a database unique constraint;
- reservation and `jti` consumption in the same database transaction;
- shared authoritative store across all server/backend instances;
- fail closed if redemption storage is unavailable;
- atomic compare-and-consume, not a read followed by a separate write;
- exact account/match/server/reservation binding;
- short validity window and bounded clock skew;
- no grant reuse after successful admission;
- connection-attempt binding to prevent a captured grant being raced from a different socket;
- authenticated server process identity and generation at redemption;
- rate limits and bounded pending handshakes per IP/account/server;
- no raw tokens in logs, metrics labels, URLs, crash dumps or telemetry;
- alerts for repeated invalid signatures, wrong audience, replay, expired grants, account mismatch and unusual pending-connection volume.

### Connection-attempt binding decision

The current backend consumes a grant by `jti` and reservation but has no live connection-attempt identifier. A captured bearer grant could potentially be raced to the same intended server before the legitimate client redeems it. Exact server/match binding reduces cross-server misuse but does not, by itself, prove which socket owns the pending attempt.

Before implementation, choose and security-review one of these approaches:

1. **Server-issued challenge bound to a pending connection:** server creates a cryptographically random, short-lived nonce for the pending socket; backend issues or binds a grant to that exact challenge after authenticating the server challenge request; redemption compares the challenge and connection-attempt record atomically.
2. **Proof-of-possession binding:** grant is bound to a client-generated ephemeral public key, and the client proves possession during the protected handshake. Key lifecycle, mobile platform support, storage and the effect of a compromised client must be documented.
3. **Another reviewed protocol** that provides equivalent socket/attempt binding and replay resistance.

Do not implement a home-grown signature, key exchange, challenge protocol or cryptographic primitive from intuition. Use established protocol/library components and review the exact UE 5.8 implementation. A nonce without a server-authenticated origin, one-time store and connection binding is not sufficient.

## 8. Steam-specific authentication

Valve documents two different session-ticket uses:

- `GetAuthSessionTicket` tickets are presented to a game server and validated through `BeginAuthSession` / the game-server auth interface. The server must wait for `ValidateAuthTicketResponse_t`; the immediate return does not establish the final identity.
- `GetAuthTicketForWebApi` tickets are for backend verification through `ISteamUserAuth/AuthenticateUserTicket`. They are not interchangeable with game-server session tickets.

Valve also documents that a session ticket is single-use and that the server must call `EndAuthSession` when the multiplayer session ends. The Steam server-side validation result can change when the player goes offline or cancels the ticket; handle subsequent validation callbacks and terminate/reauthorize the session according to the official API result.

PSZ policy:

- PC Steam login to the PSZ backend and Steam game-server authentication are separate checks.
- Do not assume a backend Steam Web API ticket automatically proves a Steam game-server session.
- Do not trust the SteamID sent beside the ticket until the provider callback confirms the identity.
- Compare the verified SteamID to the provider identity linked to the canonical PSZ account in the grant.
- If Steam verification is pending, keep the connection pending and untrusted; if invalid, timed out or unavailable past the bounded deadline, reject official competitive admission.
- End the Steam auth session on disconnect/cleanup.
- Do not use Steam auth failure as a reason to admit anonymously on official servers.

## 9. Android/iOS and canonical cross-platform identity

The target product includes Android and iOS. The admission protocol must not depend on a Steam ticket being available from a mobile client.

- Android identity proof must come from a configured, server-verifiable Google flow or a separately validated EOS Connect flow.
- iOS identity proof must come from a configured, server-verifiable Apple flow or a separately validated EOS Connect flow.
- Backend maps the verified provider subject to the same canonical PSZ account used by PC.
- The PSZ admission grant format and server-side admission policy remain provider-neutral.
- Steam PC players may undergo an additional Steam Game Server auth check; mobile players use their verified mobile provider mapping and PSZ grant.
- Provider IDs alone are not credentials.
- EOS Connect must not be treated as wired merely because `eos` is present in a TypeScript union or claim schema.
- Steam browser OpenID is not a Steam game-server session ticket and is not a substitute for a mobile-native identity design.
- The Steam-only account experience on mobile remains unresolved; do not make Steam-only mobile login a hidden admission dependency.

## 10. Transport and Unreal Engine 5.8 integration boundary

Admission grants are bearer credentials. A correctly signed token sent over an insecure initial packet can still be stolen and raced.

Required engineering gates:

1. Select the actual UE 5.8 NetDriver/transport for Windows, Android, iOS and Linux Dedicated Server.
2. Establish an authenticated encrypted channel before transmitting the admission grant or other bearer proof.
3. Confirm that the handshake protects the initial login/admission data, not only later gameplay packets.
4. Confirm the implementation works in Shipping builds and on all three client platforms.
5. Confirm there is no plaintext fallback when encryption/authentication initialization fails.
6. Confirm the server can reject a connection before gameplay PlayerState, pawn, team, inventory or replicated match data is created.
7. Ensure the server does not trust URL options, client-supplied account IDs, `NMT_Login` fields or a client-chosen server identity as proof.
8. Verify Steam callbacks and the PSZ backend redemption can complete within a bounded pending-connection deadline.
9. Confirm packet loss, reconnect, travel, server drain and server restart do not accidentally reuse a consumed grant.
10. Test that the chosen transport and security implementation are supported by the pinned UE 5.8 source/build, not inferred from UE 5.9 setup pages.

UE replication is not an authentication protocol. A replicated PlayerState or successful network connection is not proof that a player was authorized for the match.

## 11. Server workload identity and admission API

The Dedicated Server must not receive a database password, PSZ signing private key, Steam Publisher Web API key, EOS trusted-server secret for unrelated purposes, or a broad backend service credential.

Use a per-process server identity issued by the PSZ control plane:

- bound to PSZ server instance, allocation, provider resource and process generation;
- delivered through protected provider bootstrap/secret channel;
- narrowly scoped to readiness, heartbeat, admission redemption, player lifecycle and approved result operations;
- short-lived or explicitly rotatable/revocable;
- unusable by a replacement process after fencing/re-enrollment;
- never included in the client package or player grant.

A future admission redemption API should require authenticated server workload identity and accept only a bounded schema. The server must not be allowed to choose arbitrary account/match/server/allocation fields; the backend compares all values with the signed grant and current authoritative state.

Suggested logical operation (not a committed route shape):

- input: signed PSZ grant, authenticated process context, connection-attempt/challenge reference, and the server-observed provider identity result where relevant;
- backend checks: token signature/claims, current allocation and roster, reservation state/expiry, process generation, match status, sanctions, protocol compatibility, one-time grant and attempt binding;
- success: one-use admission decision bound to the pending connection, with minimal response;
- failure: stable non-sensitive reason code; no internal secrets, database detail or account enumeration.

The actual HTTP route, service identity, request signing/mTLS choice, rate limits, retry behavior and response semantics require an implementation design and tests before exposure.

## 12. Reconnect is a separate authorization flow

The current reservation schema consumes a reservation once and the consumed-grant table prevents reuse. This is correct for a one-time initial join. Do not weaken it to make reconnect work.

Research 016 already defines reconnect as a separate lifecycle:

1. Client reauthenticates its canonical PSZ account if needed.
2. Backend checks the exact match, roster slot, reconnect grace deadline, match state, current allocation/server health, sanctions and build/protocol.
3. Backend issues a fresh reconnect authorization bound to that account, match, roster slot, current server allocation/process generation, expiry and unique grant ID.
4. Server atomically redeems the reconnect grant under a distinct reconnect policy and checks whether the slot is still eligible.
5. Server restores state from its authoritative live match state, not client-submitted state.

The reconnect design must explicitly decide:

- whether a disconnected slot is held by an expiring lease;
- whether one active connection per account/slot is enforced transactionally;
- how simultaneous reconnect attempts are serialized;
- whether the previous live connection is revoked before a replacement is admitted;
- how a server process restart changes the reconnect target;
- how match completion, forfeit, sanction or account compromise invalidates reconnect;
- how a reconnect grant differs in type/audience from an initial admission grant.

A consumed initial grant must never be revived. Reconnect must not allow a player to enter a different match or bypass matchmaking.

## 13. Admission state machine

Recommended server-side connection states:

| State | Meaning | Gameplay allowed? |
|---|---|---|
| `TRANSPORT_PENDING` | Socket accepted; secure transport/auth handshake incomplete | No |
| `IDENTITY_PENDING` | Provider identity proof awaiting verification | No |
| `GRANT_PENDING` | PSZ grant received; claims being verified | No |
| `REDEMPTION_PENDING` | Backend atomic redemption in progress | No |
| `ADMITTED` | All required checks succeeded for this connection | Yes |
| `REJECTED` | Invalid proof, policy denial or timeout | No |
| `CLOSED` | Connection ended; auth sessions and pending state cleaned | No |

Allowed transitions must be monotonic. A failed or timed-out state cannot be promoted to `ADMITTED` by a late callback. A duplicate callback must not create a second PlayerState. Every pending state needs a bounded deadline and resource cap.

## 14. Failure behavior

| Failure | Required behavior |
|---|---|
| Invalid token/signature/type/algorithm | Reject; record redacted reason |
| Wrong issuer/audience | Reject; no fallback |
| Expired/not-yet-valid/excessive lifetime | Reject |
| Wrong account/provider subject | Reject; security event |
| Wrong match/server/allocation/process generation | Reject |
| Reservation absent, cancelled, expired or consumed | Reject |
| Duplicate `jti` or connection-attempt replay | Reject; alert on repeated attempts |
| Steam callback pending | Keep untrusted and pending within deadline |
| Steam callback invalid/timeout | Reject Steam PC official admission |
| Backend/store unavailable | Fail closed; bounded retry only before deadline |
| Key unavailable or unknown `kid` | Fail closed; alert; do not disable verification |
| Server credential revoked/expired | Stop new admission; drain/re-enroll |
| Server process restarted | New generation; reject old process grants |
| Client/server protocol mismatch | Reject before gameplay |
| Capacity reservation lost | Reject or request a new allocation; never overbook |
| Client disconnects mid-redemption | Resolve redemption idempotently; do not create duplicate slot |
| Late async callback after rejection/close | Ignore safely; no state resurrection |

## 15. Security test matrix

The following tests are required before production. Existing backend tests cover only a subset.

### Token and claim validation

- wrong signature and unknown signing key;
- wrong `alg`, `typ`, issuer or audience;
- token-controlled `jku`/`x5u` or remote key reference ignored/rejected;
- missing, duplicate, malformed or oversized claims;
- future `iat`/`nbf`, expired `exp`, excessive lifetime and boundary clock skew;
- protocol/build mismatch;
- grant for another account, provider subject, match, server instance, allocation or roster slot;
- expired/cancelled reservation and admission cutoff.

### Replay and concurrency

- same `jti` replayed against same server;
- same `jti` replayed against another server;
- same reservation redeemed by two different server processes;
- two simultaneous redemptions over independent database connections;
- duplicate grant issuance from retried allocation request;
- same token submitted on two sockets;
- stale challenge, reused challenge and connection-attempt substitution;
- backend timeout after commit but before response, followed by retry;
- server crash during redemption and after successful redemption;
- process restart with old grant and old workload credential.

### Identity and provider

- Steam ticket for a different SteamID than the grant;
- Steam validation callback delayed, invalid, cancelled or unavailable;
- Steam Web API ticket incorrectly supplied to game-server validation;
- mobile Apple/Google proof invalid, expired, wrong audience or linked to another PSZ account;
- EOS provider proof invalid or EOS verifier unavailable;
- provider identity unlinked, conflicted or revoked;
- nickname/SteamID/EOS PUID supplied without valid provider proof.

### Transport and Unreal lifecycle

- plaintext or unencrypted grant transmission is impossible;
- failed encryption/handshake cannot downgrade to anonymous login;
- no PlayerState, pawn, team, inventory or gameplay replication before `ADMITTED`;
- duplicate login/callback cannot spawn duplicate player actors;
- connection timeout and late callbacks cannot resurrect a rejected connection;
- packet loss, reconnect, seamless travel, server drain and server shutdown;
- Windows, Android, iOS client against Linux Dedicated Server in Shipping builds;
- server admission under flood, pending-connection exhaustion and backend degradation.

### Operational and privacy

- key rotation overlap and old-key retirement;
- signing-key compromise and emergency revocation;
- server credential rotation/revocation;
- database failover/restore and uniqueness preservation;
- bounded retention cleanup without replay window regression;
- logs/metrics/crash reports contain no raw tickets, grants, session tokens or signing secrets;
- audit access, retention and privacy review for identity and IP/security metadata.

## 16. Implementation sequence and release gates

1. **Close the architecture contract:** decide process-generation and allocation binding, connection-attempt binding, initial-join vs reconnect grant types, server workload identity and exact API callers.
2. **Complete backend composition:** instantiate admission signing/verifying, PostgreSQL store, reservation issuer and trusted gateway inside the intended runtime; add authenticated player issuance and server redemption routes only after their authorization contracts are reviewed.
3. **Complete persistence lifecycle:** reservation cancellation/expiry, issuance idempotency/retry recovery, consumed-grant retention, allocation/roster reconciliation and current sanction checks.
4. **Complete server identity:** integrate registry enrollment, process generation/fencing, protected credential delivery, rotation and revocation before enabling public server admission.
5. **Build the UE 5.8 server adapter:** verify the JWS profile in C++, enforce server-side identity/match context, and integrate pre-PlayerState admission gating.
6. **Implement secure transport:** choose and test a proven UE 5.8-compatible protected handshake for Windows/Android/iOS to Linux Dedicated Server. No plaintext fallback.
7. **Implement provider adapters:** Steam PC server auth callback; separate Apple/Google/EOS mobile identity verification. Do not advertise unconfigured providers.
8. **Implement reconnect as a separate state machine and grant type.**
9. **Run automated security, concurrency, failure-injection and load tests** against PostgreSQL and the actual server process.
10. **Run cross-platform end-to-end tests** in packaged Shipping builds with real provider test credentials and a disposable hosting environment.
11. **Enable production admission only after monitoring, key custody, incident response, rollback and privacy retention controls are approved.**

No phase should be marked complete merely because a TypeScript interface, unit test or research document exists.

## 17. Existing implementation status matrix

| Capability | Repository evidence | Status in inspected source |
|---|---|---|
| Admission claim contract | `src/admission.ts` | Implemented as backend library contract |
| ES256 JWS signer/verifier | `src/jose-admission.ts` | Implemented as backend library adapter; test coverage exists |
| Strict issuer/audience/type/algorithm checks | JOSE verifier | Implemented in adapter |
| Atomic one-time PostgreSQL consume | `src/postgres-admission-store.ts`, migration 001 | Implemented in source; production deployment not established |
| Reservation issuance primitive | `src/reservation-issuer.ts` | Implemented as internal library |
| Trusted service gateway | `src/reservation-issue-gateway.ts` | Implemented as internal library |
| Provider proof resolver | `src/trusted-reservation-command.ts` | Implemented for configured Steam/EOS adapter contract; runtime composition absent |
| Steam PSZ login verification | Steam auth runtime | Composed for backend login; not proof of UE game-server auth |
| EOS Connect verifier | Runtime audit | Not wired |
| Apple/Google identity verifiers | Runtime audit | Not wired |
| Admission runtime composition | `src/postgres-api-runtime.ts` | Not present in inspected runtime |
| Public/player-facing grant issuance route | `src/api-http-application.ts` | Not present in inspected router |
| Server-authenticated redemption route | `src/api-http-application.ts` | Not present in inspected router |
| Production key custody/key ring/rotation | JOSE adapter docs/source | Not implemented |
| Server process generation/fencing | Research 029/031 | Proposed; not integrated |
| Connection-attempt binding | Current claims/store | Not implemented |
| UE 5.8 C++ verifier and login gate | Backend repository audit | Not present in inspected backend repository; no UE build verified |
| Secure grant delivery in PC/mobile transport | Research 009 | Not implemented/tested |
| Steam Game Server auth callback in UE | Research 009 | Not implemented/tested |
| Reconnect grant/session lease | Research 016 | Separate design required; not implemented |
| Live cross-platform official match admission | End-to-end audit | Not tested or established |

## 18. Official references reviewed

1. Valve, User Authentication and Ownership: https://partner.steamgames.com/doc/features/auth  
   Separates Steam game-server session tickets, backend Web API tickets, Encrypted Application Tickets and browser OpenID. Documents the asynchronous server validation callback and one-use ticket guidance.
2. Valve, ISteamUser API: https://partner.steamgames.com/doc/api/ISteamUser  
   Documents `BeginAuthSession`, the need to wait for `ValidateAuthTicketResponse_t`, `EndAuthSession`, and the distinction between `GetAuthSessionTicket` and `GetAuthTicketForWebApi`.
3. IETF RFC 9700, Best Current Practice for OAuth 2.0 Security: https://datatracker.ietf.org/doc/html/rfc9700  
   Recommends replay protections, sender-constrained tokens where appropriate, audience restriction and treating tokens as sensitive secrets. These principles inform PSZ bearer-grant handling; PSZ admission JWTs are not OAuth access tokens.
4. Epic, Networking and Multiplayer in Unreal Engine: https://dev.epicgames.com/documentation/en-us/unreal-engine/networking-and-multiplayer-in-unreal-engine  
   Describes Unreal replication, network programming, session management and network testing. The currently surfaced general page is UE 5.9; it is not treated as proof of UE 5.8 implementation details.
5. Epic, Setting Up Dedicated Servers: https://dev.epicgames.com/documentation/unreal-engine/setting-up-dedicated-servers-in-unreal-engine?lang=en-US  
   Describes Unreal's client/server model and authoritative dedicated-server role. The currently surfaced how-to is UE 5.9; it is not claimed as a verified UE 5.8 procedure.

**Reference caveat:** provider behavior, API versions and engine documentation can change. Pin the actual Steamworks SDK and UE 5.8 source/toolchain versions during implementation. Official public documentation does not establish that PSZ has configured provider credentials, received platform approval, built the server or passed an end-to-end test.

---

## Conclusion

PSZ already has backend admission building blocks: ES256 grant signing/verification, strict claim checks, PostgreSQL atomic reservation/grant consumption, and a trusted internal reservation-issuance pattern. The next engineering problem is not inventing another ticket format. It is composing those primitives into the live runtime, authenticating the exact server process, binding the grant to the current connection attempt, protecting delivery on the actual UE 5.8 PC/mobile transport, and preventing gameplay state from existing before successful redemption.

The current source audit does not establish a complete production admission path. Keep official matchmaking fail-closed until the backend routes, server identity/fencing, UE 5.8 admission gate, secure transport, provider adapters, reconnect flow and cross-platform end-to-end tests are implemented and verified.

**Change scope:** documentation only. No runtime source, SQL migration, provider configuration, secret, cloud resource, UE project, server binary or production deployment was changed by this research document.
