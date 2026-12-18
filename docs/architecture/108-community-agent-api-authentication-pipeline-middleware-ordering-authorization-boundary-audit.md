# 108 — Community Agent API Authentication Pipeline, Middleware Ordering & Authorization Boundary Audit

**Status:** source-code audit; implementation changes not included  
**Branch reviewed:** `fix/community-agent-owner-api`  
**Scope:** Backend HTTP router, Community Agent v1 handler, Community Server owner handler, session/CSRF primitives, trusted-proxy client-key resolver, and their checked-in tests.

## 1. Executive summary

The current code has three distinct request classes and does not intentionally collapse them into one authentication mechanism:

1. **Owner browser/API operations** use the authenticated account session. Cookie-authenticated mutations additionally require an Origin and CSRF proof.
2. **Community Agent v1 machine operations** use a per-server Bearer credential. The credential is resolved to a server/credential identity before heartbeat, poll, ACK, or result processing.
3. **Enrollment** is a capability-based bootstrap operation: a one-time pairing code, client-generated credential and idempotency key are validated, then the pairing challenge is redeemed.

This separation is a sound starting boundary. The checked-in code does **not** implement DPoP, an installation-level identity, parent-installation authorization, or child-attachment authorization. Those remain target-v2 work, not current controls.

The most important gaps are not evidence of a demonstrated authentication bypass. They are incomplete ordering/negative-test coverage, deployment trust assumptions that source alone cannot prove, and a bootstrap rate-limit ordering issue: enrollment parses the bounded request body before applying its client rate limit.

## 2. Request pipeline reconstructed from source

### 2.1 Shared application router

`src/api-http-application.ts` performs, in order:

1. Parse `request.url` and reject a non-HTTPS URL.
2. Reject a supplied Origin unless it exactly matches the configured HTTPS-origin allowlist.
3. Handle CORS preflight; only GET/POST and the configured request-header allowlist are accepted.
4. Route `/v1/community-servers...` to the owner handler.
5. Route `/v1/community-agent/...` to the Agent handler.
6. Add credentialed CORS response headers for an allowed Origin.

The router is a dispatcher, not the authorization layer for these two route families. Each delegated handler repeats its own HTTPS/origin checks and applies its own authentication/authorization policy.

CORS is not authentication and must not be treated as a trust boundary. Requests without an Origin are allowed through this router; that is necessary for non-browser machine clients and means the downstream credential/session checks remain mandatory.

### 2.2 Owner operations

`src/community-server-owner-http-handler.ts`:

1. Requires HTTPS, recognizes only explicit list/detail/command/revoke/rotate routes, and enforces GET for reads and POST for mutations.
2. Validates route UUIDs and any supplied Origin against its exact allowlist.
3. Calls the injected session authenticator.
4. Validates the returned account ID, session-binding secret and transport type.
5. For cookie-authenticated mutations, requires Origin and verifies CSRF.
6. For reads, passes the authenticated `session.accountId` to owner-scoped store methods.
7. For mutations, validates body/idempotency inputs, applies account and client rate limits, and calls owner-scoped store operations.

The caller does not supply the owner account ID used by the store. It is taken from the authenticated session. The database methods receive both `accountId` and `communityServerId`, which is the correct place to enforce ownership atomically with the operation.

Cookie-authenticated GET requests do not require CSRF in this handler; state-changing POST routes do. Bearer-session mutations skip cookie CSRF, so the injected session authenticator must strictly distinguish bearer from cookie transport and must not accept a bearer session while silently relying on a browser cookie.

### 2.3 Agent v1 enrollment

`POST /v1/community-agent/enroll`:

1. Passes the shared HTTPS, method, and optional-Origin checks.
2. Reads and parses JSON with a 16 KiB declared/streamed body cap.
3. Requires the exact v1 field set: protocol version string `"1"`, pairing code, UUID enrollment idempotency key, and client-generated Agent credential.
4. Resolves the trusted client key and applies the pairing-redemption rate limit.
5. Hashes the pairing code and credential with SHA-256 and passes only digests to the store.
6. Returns server/credential IDs and protocol version; it does not return the plaintext Agent credential.

Enrollment is intentionally not authenticated by an existing Agent credential. Possession of the one-time pairing code is the bootstrap capability. The pairing challenge is owner-created through the owner-session route.

### 2.4 Agent v1 operational requests

For heartbeat, poll, ACK and result:

1. Shared router checks HTTPS, Origin policy and route dispatch.
2. Agent handler validates the exact path and POST method.
3. Agent handler reads the Authorization header using a strict Bearer-token format.
4. Store authentication resolves the token to `communityServerId` and `credentialId`.
5. A credential-scoped rate limit is consumed.
6. The bounded JSON body is parsed and validated for that operation.
7. The store performs the operation using the authenticated identity. Prior audits 087–088 and 103–104 document the transaction-level credential/generation rechecks and command locking.

This avoids parsing operational JSON before credential authentication. The handler does not accept a caller-supplied owner ID or server ID as the Agent's authenticated identity.

## 3. Positive controls confirmed in source

| Control | Source evidence | Assessment |
|---|---|---|
| HTTPS and exact Origin allowlists | Application router and both Community handlers | Present in source; deployed TLS/proxy behavior is not proven |
| Bounded JSON bodies | Agent and owner handlers cap declared and streamed bodies at 16 KiB | Present |
| Exact request fields for Agent v1 | `exactKeys` on enrollment, heartbeat, poll, ACK and result | Present |
| Bearer credential format | Anchored `Bearer psza_...` parser | Present |
| Credential-to-server identity lookup | `store.authenticateAgent(token)` | Present; transactional recheck is handled in store paths |
| Owner derived from session | `session.accountId` passed to owner-scoped store methods | Present |
| Cookie CSRF for owner mutations | Origin required and injected CSRF verifier called | Present |
| Per-account and per-client owner throttles | Owner command/revoke/rotate paths | Present |
| Per-credential Agent throttles | Heartbeat/poll/ACK/result | Present |
| No-store security responses | Agent and owner JSON helpers | Present |
| Trusted client IP resolver | Exact trusted proxy IPs; right-to-left XFF traversal; bounded chain | Present in source; actual proxy topology/configuration unverified |
| Service-to-service request signer | Separate HMAC method/path/body/timestamp/nonce signer and atomic nonce-store interface | Separate mechanism; not the Community Agent DPoP implementation |

## 4. Findings and risks

### 4.1 [HIGH] Enrollment body parsing precedes client rate limiting

The enrollment branch calls `readJson` and validates the complete body before it resolves the trusted client key and consumes the `pairing_redeem` rate limit. The streamed body is bounded at 16 KiB, which limits per-request memory/parse cost, but an unauthenticated caller can still repeatedly spend bounded parsing work before the application-level enrollment throttle is reached.

**Required correction before production exposure:**
- Apply a cheap edge/IP-level request throttle before body parsing.
- Keep a strict streamed body cap independent of Content-Length.
- After the bounded parse, apply the pairing-code/client/account abuse controls before expensive database work.
- Consider a separate malformed-enrollment throttle so invalid payloads do not bypass meaningful abuse accounting.
- Do not move the only rate limit after successful challenge lookup; invalid pairing attempts must also be throttled.

This is a hardening gap, not proof that the endpoint can be exhausted in a deployed environment. Edge limits and infrastructure controls were not inspected.

### 4.2 [HIGH] Owner authentication transport contract is delegated and not fully demonstrated here

The owner handler trusts the injected `authenticate(request)` result to identify whether the request used a cookie or bearer transport. It validates the returned transport enum and applies CSRF to cookie mutations, but does not itself parse/reject mixed cookie-plus-Authorization credentials.

**Required contract and tests:**
- Cookie transport must require the expected session cookie and reject Authorization credentials.
- Bearer transport must require exactly one valid Authorization credential and reject session cookies.
- Ambiguous/mixed credentials must fail closed; never select whichever credential happens to authenticate.
- Test invalid, duplicated, malformed and conflicting cookie/Authorization combinations.
- Ensure the session authenticator derives `accountId` only from verified session state, never request fields.

The exact runtime session-authenticator wiring was not proven by this handler-only review; this is a boundary contract to verify in the composition root.

### 4.3 [HIGH] Proxy and canonical external-origin trust remain deployment gates

The shared router checks `request.url` for HTTPS. The trusted-client resolver uses the TCP peer address and only trusts X-Forwarded-For from an exact configured proxy IP, walking the chain from right to left and rejecting malformed/overlong chains.

The source does not prove:
- TLS is terminated only at the intended edge;
- the edge strips client-supplied forwarding headers and writes its own;
- the backend listener is unreachable except through trusted proxies;
- the Fetch Request URL scheme/host are reconstructed from a trusted source;
- the deployed proxy chain matches the configured trusted proxy list.

**Required deployment evidence:** proxy configuration, firewall/listener policy, trusted proxy inventory, forwarding-header overwrite tests, external HTTPS smoke test, and a test proving spoofed XFF from an untrusted peer cannot alter the rate-limit identity.

Do not derive DPoP `htu` from arbitrary forwarded Host/Proto headers. V2 must use a documented canonical external URL derived only from a trusted ingress configuration.

### 4.4 [MEDIUM] Duplicate security-header behavior lacks explicit regression tests

The Bearer parser uses `Headers.get("authorization")` and an anchored token expression. A comma-joined or otherwise malformed combined value should fail the expression, but the checked-in tests do not explicitly establish behavior for duplicate Authorization headers, duplicate Origin headers, or duplicate future DPoP headers across the actual Node HTTP adapter.

**Required tests at the raw HTTP adapter boundary:**
- duplicate Authorization fields;
- multiple/combined Origin fields;
- duplicate DPoP fields for v2;
- whitespace and comma-combination variants;
- ensure ambiguity is rejected before credential lookup or side effects.

For DPoP specifically, RFC 9449 requires that there not be more than one DPoP request header field and that the proof be a single well-formed JWT.

### 4.5 [MEDIUM] Agent enrollment abuse controls are less complete than operational-request controls

Operational requests authenticate the credential and apply credential-scoped rate limits before reading JSON. Enrollment is a public bootstrap route and cannot use an existing Agent credential, so it relies on pairing-code secrecy, one-time challenge state, client throttling and owner-controlled challenge creation.

The current enrollment path has no separate account-scoped redemption throttle because the owner account is discovered only when the challenge is redeemed. The store may enforce challenge-level atomicity, but this audit does not claim a global anti-distributed-abuse control.

**Required controls:** edge/IP throttle, challenge-digest attempt controls, atomic one-time redemption, alerting on repeated invalid/expired codes, and tests for concurrent redemption and distributed attempts.

### 4.6 [MEDIUM] Error classification obscures trusted-client configuration failures

In the Agent handler, `clientKey()` throws a `TypeError` when the trusted client identity is unavailable or invalid. The outer handler maps every `TypeError` to `INVALID_REQUEST_BODY` (400). A trusted-proxy/configuration failure can therefore be surfaced as a client-body error rather than an infrastructure/configuration failure.

**Required correction:** use distinct typed errors for invalid client input versus trusted identity infrastructure failure; map the latter to a generic 503 and emit a structured, secret-free operational event. Do not return internal proxy details to the caller.

### 4.7 [MEDIUM] Rate limiting occurs after body parsing on owner mutations

The owner handler authenticates and, for cookie mutations, verifies CSRF before parsing mutation bodies. However, command/revoke/rotate payloads are parsed and validated before the account/client rate limits are consumed. The body is capped at 16 KiB and the session/CSRF gate reduces exposure, but authenticated clients can repeatedly consume bounded parsing work before throttling.

**Required correction:** retain the pre-parse authentication/CSRF gates and add a coarse authenticated account throttle before JSON parsing, followed by operation-specific account/client throttles after the action is known. Ensure invalid payloads are also counted without allowing untrusted callers to select arbitrary rate-limit identities.

### 4.8 [MEDIUM] Current v1 Agent identity is child-scoped, not installation-scoped

The authenticated Agent identity is `{ communityServerId, credentialId }`. This matches the current v1 data model but does not implement the approved target architecture of one installation managing multiple independent child servers.

Until v2 exists, do not reuse one v1 credential across sibling servers or infer a parent installation from a child credential. V2 authorization must verify:
- active installation identity and active key-bound credential;
- explicit active attachment of the requested child server to that installation;
- current child process generation;
- child-level operation permissions;
- parent installation disable/revocation state.

The database transaction must recheck these facts at the point of side effect, not only in middleware.

### 4.9 [LOW] CORS policy is not a complete browser security policy

The shared router returns credentialed CORS headers for exact allowed origins and allows only GET/POST with a narrow header list. This is useful browser isolation but does not authenticate callers, prevent non-browser requests, or replace CSRF. The CORS allowed-header list currently does not include `DPoP`; this is not a blocker for the current non-browser v1 Agent protocol, but must be deliberately reviewed if any browser-based v2 client is introduced.

## 5. Target v2 DPoP authentication pipeline

The following is a design target, **not current implementation**. Keep owner session authentication separate from Agent installation authentication.

1. **Trusted ingress:** enforce TLS; reject invalid external host/scheme; establish one canonical external origin/URI from trusted deployment configuration.
2. **Cheap request guards:** route/method, maximum header sizes, duplicate security-header rejection, content-length sanity, and streamed body limit.
3. **Credential syntax:** require exactly one Authorization credential and exactly one DPoP proof header; reject unsupported/mixed v1/v2 modes.
4. **Proof parsing:** require one compact JWT; validate bounded header/claim sizes; require `typ=dpop+jwt`, supported asymmetric algorithm and public-only JWK.
5. **Proof cryptography and request binding:** verify signature; validate `htm`, canonical `htu`, `iat`/accepted time window, unique `jti`, and nonce when required by server policy.
6. **Credential/key binding:** resolve the presented credential to an active installation credential and compare the proof JWK thumbprint with the registered key binding. Validate `ath` against the presented access token where the DPoP access-token profile requires it.
7. **Atomic replay prevention:** atomically claim `(jkt, jti)` in shared durable storage with a uniqueness constraint and bounded retention; fail closed if the replay store is unavailable. Do not consume replay state for a proof that has not passed signature and claim validation.
8. **Installation authorization:** verify installation status, key/credential status, revocation/disable state and owner/installation binding.
9. **Child authorization:** verify the requested child is actively attached to this installation and belongs to the same owner; verify child generation and operation scope.
10. **Payload/idempotency validation:** validate operation schema and bind retries to a stable idempotency key and canonical payload fingerprint. DPoP does not sign arbitrary JSON bodies.
11. **Transactional execution boundary:** recheck credential, installation, attachment, child generation and authorization under the documented lock order; persist command/audit state atomically before reporting acceptance.

The exact ordering between installation lookup and replay insertion must be implemented to prevent both unauthenticated database amplification and replay races. The replay claim must be shared across all API replicas. The nonce is not a one-use challenge: RFC 9449 permits a server-provided nonce to be reused by distinct proofs within its accepted validity policy; `jti` is unique per proof. Pairing challenges and enrollment idempotency keys have separate one-time/logical-operation semantics.

DPoP proves possession of a private key. It is not, by itself, authorization to manage a VPS or child server. The backend must still validate the active credential and explicit resource authorization.

## 6. Required test matrix before implementation approval

### Router and ingress
- HTTP URL rejected; HTTPS accepted.
- Exact allowlisted Origin accepted; unknown Origin rejected; missing Origin remains supported only for machine/API clients as designed.
- CORS preflight rejects unsupported method/header and never acts as authentication.
- Trusted proxy XFF spoofing, malformed chain, excessive chain, IPv4-mapped IPv6 and untrusted TCP peer cases.
- Raw adapter duplicate Authorization/Origin/DPoP headers.

### Owner API
- Cookie session + valid CSRF succeeds for mutation.
- Cookie session without Origin, without CSRF, invalid CSRF or cross-origin request fails.
- Bearer session succeeds only through the explicitly supported bearer transport.
- Cookie + Authorization ambiguity fails closed.
- Caller-supplied account/owner IDs cannot change the session-derived owner.
- Cross-owner server IDs return the same non-disclosing not-found behavior.
- Rate limits count malformed and valid attempts appropriately.

### Agent v1
- Missing/malformed/duplicate Authorization fails before store operation.
- Invalid/revoked credential fails before heartbeat/poll/ACK/result side effects.
- Oversized streamed body rejected even without Content-Length.
- Wrong content type, invalid UTF-8, malformed JSON, array/scalar JSON and unknown keys rejected.
- Enrollment malformed-body, invalid-code, expired-code, repeated-code and concurrent-redemption cases.
- Enrollment throttling runs before expensive database challenge redemption; coarse edge throttle runs before JSON parsing.
- Trusted client resolver failure maps to infrastructure error, not malformed-body error.
- Credential revoke/rotate races remain transactionally fenced.

### Agent v2
- Invalid signature, `alg=none`, private JWK material, wrong `typ`, wrong `htm`, wrong `htu`, stale/future `iat`, invalid nonce, wrong `ath`, wrong thumbprint, duplicate DPoP header and replayed `jti`.
- Concurrent replay attempts across multiple API replicas: exactly one claim succeeds.
- Replay store outage fails closed.
- Revocation/installation disable/child detach races with command submission.
- Body mutation with same idempotency key is rejected by payload fingerprint policy.
- No downgrade from v2 to v1 bearer path for a v2 installation credential.

## 7. Acceptance gates

Do not mark the authentication pipeline production-ready until:

- the runtime session authenticator and composition-root wiring are reviewed;
- raw HTTP adapter behavior for duplicate security headers is tested;
- edge/proxy/TLS/firewall configuration is evidenced;
- enrollment and owner mutation pre-parse throttles are defined and tested;
- trusted-client infrastructure failures have correct error classification and secret-free observability;
- all Agent store operations recheck current authorization transactionally;
- v2 DPoP, installation/child authorization and shared replay protection are implemented and tested before any claim that v2 is active.

## 8. Scope and verification limits

Reviewed source files:
- `src/api-http-application.ts`
- `src/community-agent-http-handler.ts`
- `src/community-server-owner-http-handler.ts`
- `src/session-http-handler.ts`
- `src/csrf-protection.ts`
- `src/trusted-proxy-client-key.ts`
- `src/service-request-auth.ts`
- `src/api-http-application.test.ts`
- `src/community-agent-http-handler.test.ts`
- `src/community-server-owner-http-handler.test.ts`

This was a static source review. No TypeScript tests, typecheck, build, PostgreSQL integration tests, raw-socket adapter tests, penetration test, proxy/TLS validation, deployment inspection or live request replay was executed. Existing test files contain positive-path and selected rejection tests, but do not cover the full matrix above.

No application source, Go Agent code, SQL, migration, test, CI configuration, deployment, database, secret or production resource was changed by this audit. Only this audit document is intended to be committed.

## 9. Standards reference

- RFC 9449, *OAuth 2.0 Demonstrating Proof of Possession (DPoP)*: https://www.rfc-editor.org/rfc/rfc9449.html
  - Section 4.3 defines proof validation requirements, including one DPoP header, proof syntax, asymmetric algorithm, signature, request method/URI, nonce and time checks.
  - Sections 6 and 7 describe binding the public key to the access token.
  - Section 11.1 discusses proof replay and the need for a limited acceptance window and replay tracking.
  - DPoP is proof-of-possession, not a complete authorization decision; body integrity is not automatically provided by the standard.
