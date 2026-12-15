# Research 036 — Player Session Authentication and Admission Issuance Architecture

**Project:** Plague-Strike Zombie (PSZ)  
**Status:** proposed target architecture grounded in current source; documentation only  
**Branch / PR:** `research/steamworks-backend-scope-audit`, PR #5  
**Date:** 15 December 2026  
**Source baseline inspected:** Research branch head `29386baef2cc5eba5a326897fdc328e58fe81657`  
**Related documents:** Research 034, Research 035, Architecture 007  
**Engine/platform direction:** UE 5.8; Windows PC, Android and iOS; official matches on PSZ-authoritative Dedicated Servers

## 1. Decision summary

This document proposes **PSZ-session-authenticated player admission issuance** as the default player-facing model.

The player first authenticates with PSZ. The admission endpoint then authenticates the existing PSZ session and derives the canonical account ID exclusively from server-side session state. The endpoint must not accept an account ID, provider subject, match ID, server ID, allocation ID or reservation ID as authority from request JSON.

The backend then resolves a verified platform identity already linked to that PSZ account, obtains the player's current authoritative allocation and server-readiness state, issues a short-lived admission grant and persists its reservation before returning the token.

This is a target architecture, not implemented functionality. Current session authentication and Steam login are composed in the API runtime; admission issuance is not.

## 2. Source-backed current state

The audit inspected:
- `src/session-service.ts`
- `src/postgres-session-store.ts`
- `src/session-http-handler.ts`
- `src/steam-auth-service.ts`
- `src/steam-auth-http-handler.ts`
- `src/postgres-steam-account-store.ts`
- `src/account-identity-linking.ts`
- `src/account-identity-link-http-handler.ts`
- `src/postgres-api-runtime.ts`
- `src/api-http-application.ts`
- `src/postgres-match-allocation-store.ts`
- `src/reservation-issuer.ts`
- `src/postgres-admission-store.ts`
- `src/admission.ts`
- `src/jose-admission.ts`
- Research 034, Research 035 and Architecture 007.

### 2.1 Existing session foundation

The current session service:
- issues opaque tokens with the `pszs_` prefix and 32 random bytes encoded as base64url;
- stores a SHA-256 digest rather than the raw token;
- stores account ID, created/idle expiry/absolute expiry and revocation state;
- supports token authentication, extension, rotation and revocation;
- returns a server-derived account ID and an HMAC-derived session-binding secret after authentication.

The PostgreSQL session store locks session/token rows during lookup and treats reuse of a consumed token as a signal to revoke the session. Rotation is transactional and retires the previous token.

The current authenticator accepts either one Bearer credential or a session cookie, and rejects a request that supplies both transports. The HTTP session handler applies CSRF verification to cookie transport and supports Bearer transport for native clients.

### 2.2 Existing login and account identity

The Steam login handler:
- accepts a strict JSON body containing only `platformProof`;
- rejects pre-existing cookie/Authorization credentials;
- checks allowed Origin when present and rejects cross-site fetches;
- uses a shared rate limiter;
- verifies the Steam proof through the configured Steam verifier;
- finds or creates a canonical PSZ account linked to the verified SteamID;
- issues a PSZ session;
- returns an HttpOnly Secure cookie to browser-origin requests, or a Bearer token in JSON to native requests without an Origin header.

The account-link handler is already designed around an authenticated PSZ session: account ID and session binding are passed from the authenticator, not accepted from request JSON. This is a useful pattern for admission issuance.

### 2.3 Existing admission components

The repository has:
- provider-neutral admission claim validation and orchestration;
- ES256/JWS signer/verifier primitives;
- a reservation issuer with a maximum configured grant lifetime of 300 seconds;
- PostgreSQL reservation creation and one-time grant-consumption storage;
- a match-allocation store.

However:
- the admission signer, issuer and stores are not composed into `createPostgresApiRuntime`;
- there is no player-facing admission issuance HTTP route;
- the runtime's current identity linking enables Steam only;
- the current allocation lookup returns an unexpired row marked `allocated`, not proof that a process is ready, healthy, compatible or fenced;
- reservation creation is not yet a retry-safe idempotent issuance protocol that can safely recover a response lost after persistence.

## 3. Target trust model

The following identities must remain separate:

| Principal / object | How it is established | Must not be supplied as authority by |
|---|---|---|
| PSZ player session | Opaque token authenticated against PostgreSQL session state | Request JSON |
| Canonical PSZ account | Account ID from authenticated session record | Client accountId |
| Platform identity | Verified provider subject already linked to canonical account | Client providerSubject |
| Match allocation | Trusted allocator state | Client match/server/allocation IDs |
| Server process | Separately enrolled workload identity and current process generation | Player session or heartbeat token |
| Admission grant | PSZ backend signature over trusted identity/allocation claims | Client-created token |

**Invariant:** possession of a valid PSZ player session authenticates the PSZ account. It does not, by itself, prove that a particular game server is ready or that the account is currently assigned to that server.

The player-facing endpoint must not call the internal HMAC reservation gateway as if the player were a trusted backend service. HMAC service credentials remain backend-only.

## 4. Proposed player-facing API contract

### 4.1 Route

Proposed route:

`POST /v1/matches/admission`

The exact route name is provisional and should be frozen with the API implementation plan before coding.

The endpoint:
- requires HTTPS;
- accepts no client-selected identity or allocation fields;
- authenticates one PSZ session credential;
- returns `Cache-Control: no-store` and `Pragma: no-cache`;
- returns generic authentication/admission errors without exposing whether another account or allocation exists;
- uses a strict bounded request contract. Preferred initial body: empty body; if a client request identifier is later required, it must be an opaque idempotency key with server-side scope and cannot select an account or allocation.

No GET endpoint should issue grants, because issuance creates a one-time reservation and is a state-changing operation.

### 4.2 Browser cookie transport

For cookie-authenticated requests:
1. Require an exact configured Origin.
2. Reject cross-site Fetch Metadata where available.
3. Authenticate the HttpOnly, Secure, host-only `__Host-` session cookie.
4. Require a CSRF token bound to the authenticated session, using the existing CSRF mechanism.
5. Reject requests that also include an Authorization header.
6. Apply shared account and client rate limits.

A cookie request with no Origin must fail closed. CORS is not a substitute for CSRF protection.

### 4.3 Native Bearer transport

For Android/iOS/native clients:
1. Accept exactly one `Authorization: Bearer pszs_...` credential.
2. Reject cookie credentials on this transport.
3. Require HTTPS and strict token parsing.
4. Apply shared account and client rate limits.
5. Never put the bearer token or admission grant in URLs, logs, analytics, crash reports or push payloads.

Native clients generally do not use browser CSRF semantics, but must still protect bearer tokens in platform secure storage and prevent accidental disclosure.

### 4.4 Request data and response

The client must not submit `accountId`, `providerSubject`, `matchId`, `serverInstanceId`, `allocationRequestId`, `reservationId` or `grantId`.

Successful response shape (illustrative contract, not a committed API schema):

```json
{
  "status": "admission_ready",
  "grant": "<short-lived signed admission grant>",
  "expiresAt": 0,
  "protocolVersion": 1
}
```

The exact response fields must be minimized. Do not return internal provider resource identifiers, server credentials, signing metadata or database details. The endpoint should return only the connection information and grant material actually required by the client to initiate the approved connection flow. Connection endpoint delivery is a separate design decision and must not expose a secret workload credential.

## 5. Proposed server-side issuance sequence

1. **Authenticate session.** Use the existing session authenticator. If invalid, expired, revoked or unavailable, fail closed.
2. **Derive account.** Take canonical `accountId` only from the authenticated session result. Ignore or reject any client-supplied identity fields.
3. **Resolve linked platform identity.** Query trusted account-platform identity storage for an active verified identity belonging to this account. For the first Steam-only release, require exactly one eligible Steam identity. For future multi-provider support, define a deterministic provider-selection policy; a client preference may select only among identities already linked to this account and must never supply the subject.
4. **Resolve allocation.** Query the authoritative allocator state for the current account assignment.
5. **Check eligibility and readiness.** Verify match state, roster membership, allocation state, server readiness, process generation/fencing, server build/protocol compatibility, region/endpoint state and reservation capacity. A row merely marked `allocated` is insufficient.
6. **Create issuance attempt.** Establish a server-side idempotency record and a unique grant/reservation identity before returning anything.
7. **Sign grant.** Use a configured PSZ issuer and audience, pinned ES256 key, explicit `kid`, short lifetime, protocol version and claims bound to account, linked provider identity, match, server, reservation and unique grant ID.
8. **Persist reservation.** Persist the reservation and issuance result using a transaction/recoverable state machine. Never return a token unless the backend can prove that its reservation is durably recorded.
9. **Return minimum response.** Return grant and only the connection data required for the client to contact the assigned server.
10. **Audit safely.** Record request/attempt ID, account reference, match reference, result and timing. Never log raw session token, platform ticket, HMAC secret, signing key or admission token.

Any dependency outage, ambiguous authority, missing linked identity, missing allocation, non-ready server or persistence uncertainty must fail closed. Do not fall back to client-supplied IDs or platform proof as a substitute for the PSZ session.

## 6. Platform identity policy

The existing admission claims bind both canonical account ID and platform identity provider/subject. The proposed session-based flow therefore needs a server-side lookup from account ID to a verified linked provider identity.

Initial policy proposal:
- First implementation supports the already wired Steam identity only.
- The account must have an existing verified Steam link.
- The server derives SteamID from the database link; it does not trust a SteamID sent by the client.
- If no Steam identity is linked, return a generic `ADMISSION_IDENTITY_UNAVAILABLE` result and require the separate authenticated account-link flow.
- EOS/mobile providers are added only after their proof verifiers, linking, runtime configuration and target-platform tests are implemented.

A PSZ session remains the account authentication mechanism; the linked provider identity is an attribute used to bind the grant and enforce game/platform policy. Do not silently switch between platform-proof-authenticated and PSZ-session-authenticated issuance models.

## 7. Idempotency, concurrency and response-loss handling

The current issuer creates a new reservation ID and grant ID for each call, signs the grant, then persists a reservation. The current PostgreSQL store enforces uniqueness for allocation request ID and returns a conflict for a duplicate. It does not return the previously issued grant for a retry.

This is not sufficient for a mobile/PC client that may retry after a timeout when the server committed the reservation but the response was lost.

Before implementation, define an issuance-attempt state machine with:
- a client-generated high-entropy idempotency key (or server-issued attempt ID) scoped to the authenticated account and intended match attempt;
- a unique database constraint on the idempotency scope;
- a request fingerprint that excludes secrets and rejects reuse of the same key with different semantic input;
- one canonical reservation/grant per successful attempt;
- safe recovery of the same grant after a lost response, only while it remains valid and unconsumed;
- explicit behavior when the grant has expired, was consumed, the allocation changed, or the server generation changed;
- bounded retention and cleanup rules;
- transactional handling of concurrent duplicate requests across API instances.

Never mint multiple simultaneously valid grants for the same admission attempt as an accidental consequence of client retries. Do not store raw player session tokens or raw platform tickets in the idempotency table.

## 8. Session lifecycle and revocation semantics

The current session service supports token rotation and per-session revocation. Admission issuance must re-authenticate the session on every request; it must not trust an account ID cached by the game client.

Important distinction:
- Revoking a PSZ session prevents future issuance using that session.
- It does not automatically revoke an already issued, still-valid admission grant unless the admission system explicitly checks session/account security state at redemption.
- Once a grant is consumed and the player is admitted, the live game connection must be governed by the game-server session/match policy, not by repeated HTTP checks of the login token.

Before release, decide whether account-wide revoke-all, compromised-session handling or security sanctions must also invalidate pending, unconsumed admission grants. If so, implement a server-side revocation/version check or atomically cancel pending reservations. Do not assume session revocation currently cascades into reservation cancellation.

## 9. Admission grant and Dedicated Server boundary

The player-facing API must never expose:
- server heartbeat bearer token;
- Dedicated Server workload credential;
- HMAC service-to-service key;
- admission signing private key;
- database credentials.

The client may carry the signed admission grant to the assigned server, but the Dedicated Server must validate it through a separate server-side trust path:
1. authenticate the Dedicated Server process using its own workload identity;
2. validate the grant signature and pinned issuer/audience/algorithm/type/key policy;
3. validate expiry, protocol, match, server instance and process generation;
4. bind redemption to the current connection attempt and authenticated game connection;
5. atomically consume reservation/grant state in shared authoritative storage;
6. reject replay, wrong-server, stale-generation and concurrent redemption attempts.

The current `PostgresAdmissionStore.consumeGrant` provides an atomic reservation transition and unique grant-ID insertion. It does not itself authenticate the Dedicated Server workload, bind a network socket/connection attempt, or establish process-generation fencing. Those checks must be designed and composed around it.

## 10. Rate limits and abuse controls

The new route requires a shared atomic limiter across backend instances, not an in-memory per-process counter.

Minimum dimensions:
- canonical account ID;
- trusted client network identity resolved behind configured trusted proxies;
- session/authentication failure bucket;
- issuance attempt/idempotency key;
- match/server capacity and allocation limits.

Avoid using raw bearer tokens, session IDs or platform tickets as rate-limit keys. Store only keyed digests where a credential-derived limiter key is unavoidable.

A rate-limit store outage must fail closed for admission issuance. Use separate limits for login, session management, admission issuance and server redemption so one surface cannot consume all capacity.

## 11. Required API/runtime composition changes (future implementation plan)

When implementation is approved, the expected composition will include:
- existing session authenticator and CSRF verifier;
- a dedicated admission issuance HTTP handler;
- shared admission rate limiter;
- account-to-verified-provider-identity lookup store;
- authoritative allocation and readiness service (not just current `findActiveAllocation`);
- issuance idempotency/reservation store;
- configured ES256 signer and key ID;
- reservation issuer;
- API router registration in `createApiHttpApplication`;
- PostgreSQL runtime wiring and explicit environment/config validation.

Do not add secrets or private keys to source control. Prefer KMS/HSM or a managed secret store for production private-key custody. Public verification keys must be pinned/configured by trusted server configuration; never follow token-controlled `jku` or `x5u` URLs.

## 12. Required tests and acceptance criteria

### Session and transport
- no credential → 401;
- expired/revoked/rotated/consumed session → rejected;
- cookie plus Authorization → rejected;
- malformed/duplicate session cookie → rejected;
- cookie request without allowed Origin or valid CSRF → rejected;
- native Bearer request with cookie also present → rejected;
- account ID in request JSON cannot override authenticated account;
- no-store headers present on successful and error responses.

### Identity and allocation
- no linked provider identity → fail closed;
- provider subject supplied by client → rejected/ignored, never trusted;
- identity linked to a different account → cannot be selected;
- no active allocation → no grant;
- allocation is expired, cancelled, stale or not roster-authorized → no grant;
- server not ready, unhealthy, incompatible or wrong process generation → no grant;
- client-supplied match/server/allocation IDs cannot change selected allocation.

### Idempotency and persistence
- concurrent identical requests across multiple API instances produce one canonical issuance;
- same idempotency key with different semantic request is rejected;
- persistence failure returns no grant;
- commit succeeds but response is lost → retry safely recovers the same still-valid grant;
- expired/consumed grant is never reissued as valid;
- allocation changes between request and persistence → transaction/policy rejects stale issuance.

### Security and operations
- rate-limit store unavailable → fail closed;
- signer unavailable or wrong key ID → fail closed;
- no secret/token in logs or error responses;
- metrics distinguish invalid session, no identity, no allocation, not-ready server, rate-limited and dependency failure without leaking account existence;
- end-to-end tests use real PostgreSQL and at least two concurrent API workers.

### Release gate
The route is not production-ready until all tests above pass, the private server redemption boundary is separately tested, and a UE 5.8 client plus Linux Dedicated Server prototype completes a real first-match flow.

## 13. Open decisions

These decisions are intentionally not guessed:
1. Exact route name and response/connection endpoint contract.
2. Whether first release is Steam-only for admission identity (recommended given current runtime wiring) or includes another fully verified provider.
3. Idempotency key issuance and retention policy.
4. Exact server readiness and process-generation data contract.
5. Whether session/account security revocation cancels pending reservations or only blocks new grants.
6. Whether admission grants are redeemed directly by the Dedicated Server or through a private backend redemption service; both require a separate workload identity boundary.
7. Exact grant lifetime within the existing issuer's current maximum of 300 seconds, selected from measured connection startup/retry requirements rather than guesswork.

## 14. Change scope and limitations

**This document is research/design only.** It changes no TypeScript runtime, tests, SQL migrations, environment variables, secrets, HTTP routes, provider account, cloud resource, UE project or build.

The source audit establishes the code-level contracts described above. It does not verify production deployment, live Steam/EOS behavior, actual secure storage on Android/iOS, cloud KMS configuration, production load, or UE 5.8 game-server integration.

## Conclusion

The current backend already has a meaningful PSZ session foundation. The safest next design is to make that authenticated session the source of the player's canonical account identity, then derive linked platform identity and allocation from trusted backend state.

The implementation order is: **session-authenticated endpoint → account-linked provider lookup → authoritative allocation/readiness → retry-safe issuance persistence → ES256 grant response → private Dedicated Server workload authentication and connection-bound redemption → UE 5.8 end-to-end validation**.

No client-supplied identity or allocation field may become authoritative at any point in this chain.
