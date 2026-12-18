# Audit 107 — Community Agent DPoP Cryptographic Readiness & Go/Backend Interoperability

**Backend branch:** `fix/community-agent-owner-api`  
**Agent branch:** `feature/community-agent-control-plane`  
**Depends on:** Audits 080, 081, 093, 105 and 106.  
**Scope:** source-level readiness for ES256/P-256 DPoP, JWK validation/thumbprints, proof claims, access-token binding, nonce behavior, replay protection, canonical URI handling, and shared Go/TypeScript conformance.  
**Change class:** documentation-only. No cryptographic implementation, source code, test, migration, CI configuration, database or deployment was changed.

## 1. Executive decision

**DPoP is not implemented in either reviewed runtime path.** The current Backend Agent handler authenticates a v1 bearer token. The Go Agent sends `Authorization: Bearer ...`; it does not construct or send a DPoP proof. No ES256 verifier, JWK thumbprint binding, nonce protocol, or shared `jti` replay ledger was found in the inspected Agent paths.

The architecture is sufficiently specified to begin a controlled implementation design, but not to claim cryptographic readiness or release readiness. Audit 081 already provides the detailed normative profile and cross-language test plan. This audit checks current source against that profile and identifies the implementation boundary and a nonce-semantics correction that must be preserved.

**Release status: BLOCKED.** Keep the current v1 bearer implementation explicitly server-scoped and isolated. Do not label it DPoP, proof-of-possession, or replay-resistant.

## 2. Source evidence inspected

### Backend branch `fix/community-agent-owner-api`

- `src/community-agent-http-handler.ts`
- `src/postgres-community-agent-store.ts`
- `src/community-agent-http-handler.test.ts`
- `docs/architecture/080-community-agent-v2-enrollment-dpop-proof-of-possession-design.md`
- `docs/architecture/081-community-agent-dpop-cryptographic-conformance-replay-protection-audit.md`
- `docs/architecture/093-community-agent-installation-enrollment-v2-identity-binding-multi-server-authorization-contract.md`

### Go Agent branch `feature/community-agent-control-plane`

- `community-agent/go.mod`
- `community-agent/internal/protocol/client.go`
- `community-agent/internal/protocol/types.go`
- `community-agent/internal/protocol/client_test.go`
- `community-agent/README.md`

The Agent module's `go.mod` declares Go 1.23 and no external dependencies. The inspected protocol package contains no DPoP/JWS/JWK implementation. This is a bounded statement about the reviewed module and branches, not every possible external artifact.

## 3. Current Backend behavior

The current HTTP handler:
- routes only `/v1/community-agent/*` endpoints;
- requires HTTPS at the Fetch request URL;
- parses the Agent Authorization value using the `Bearer psza_...` form;
- calls `store.authenticateAgent(token)`;
- has no DPoP header parsing or proof-verification stage;
- does not validate `typ`, `alg`, `jwk`, `jti`, `htm`, `htu`, `iat`, `nonce`, `ath`, or a key thumbprint.

The enrollment handler accepts a client-generated v1 Agent credential and passes its SHA-256 digest to the store. Subsequent Agent operations resolve the credential to a child `communityServerId` and `credentialId`. There is no installation parent or key-bound installation credential in this path.

The inspected Agent handler test file contains no DPoP/JWK/nonce/`jti`/ES256 test cases. Existing tests exercise the v1 HTTP contract; they do not establish DPoP behavior.

## 4. Current Go Agent behavior

The Go protocol client:
- stores a bearer credential as a string in the in-memory `Client`;
- sets `Authorization: Bearer <credential>` on authenticated calls;
- does not set a `DPoP` header;
- does not generate or persist a P-256 key;
- does not serialize a JWK or calculate an RFC 7638 thumbprint;
- does not generate `jti` values or validate nonce challenges;
- does not calculate the DPoP `ath` claim;
- has no DPoP signing or proof-validation test vectors in the inspected protocol tests.

The current `Enroll` DTO mismatch identified in Audit 105/106 remains a separate blocker. DPoP must not be layered onto the old enrollment response expectation. The v2 enrollment contract must first be frozen so both sides agree on client-generated credential handling, public-key registration, and non-secret response fields.

## 5. Required cryptographic profile

Use the profile proposed by Audit 080 and refined by Audit 081:

### Protected JOSE header

- `typ` exactly `dpop+jwt`;
- `alg` exactly `ES256` for this project profile;
- `jwk` contains the public P-256 key only: `kty=EC`, `crv=P-256`, `x`, `y`;
- reject private JWK parameter `d`, unexpected private members, unsupported curves, algorithm/key-type mismatch, and unrecognized critical headers.

### Claims

- `jti`: fresh unique proof identifier for every HTTP attempt;
- `htm`: exact HTTP method;
- `htu`: canonical external target URI, excluding query and fragment;
- `iat`: proof creation time, checked against the one configured proof-age/future-skew policy;
- `ath`: base64url(SHA-256(ASCII bytes of the exact access-token value)) whenever the proof accompanies an access token;
- `nonce`: latest acceptable server nonce when the Backend's nonce policy requires it.

DPoP proves possession of a private key. It is not, by itself, owner authentication or authorization. Backend must separately validate active credential/key status, installation state, explicit child attachment, owner policy and operation-specific state.

### ES256 implementation constraints

- Use a maintained JOSE/JWT implementation or a narrowly scoped reviewed implementation with independent conformance evidence; do not write ad hoc compact-JWT or ECDSA serialization.
- Pin and review the exact library version and supported algorithm behavior.
- Ensure ECDSA signature encoding is interoperable JWS format; do not assume Go's native ECDSA signature byte representation is automatically JWS-compatible.
- Reject malformed compact serialization, duplicate/ambiguous JSON members, oversized headers/proofs, invalid coordinates, invalid signature lengths, and unsupported JOSE parameters.
- Compare key binding and `ath` safely; avoid leaking secrets in errors or logs.

## 6. JWK thumbprint and token binding

For the selected EC P-256 public key, calculate the RFC 7638 SHA-256 JWK thumbprint over the canonical required public members (`crv`, `kty`, `x`, `y`) and base64url-encode the digest without padding.

Backend must compare the proof's calculated public-key thumbprint with the thumbprint stored for the active installation credential. Merely verifying a signature using the JWK supplied in the same proof is insufficient: an attacker could generate their own key and sign a proof with it unless that key is bound to the credential.

The access-token hash `ath` is calculated from the exact ASCII token value carried in the DPoP Authorization scheme, not from the Authorization header text and not from a decoded token. Verify the hash against the exact token presented to the Backend.

The current v1 credential is not a DPoP-bound credential. Do not silently treat an existing bearer token as key-bound. Do not synthesize private keys for legacy agents. v1 compatibility remains child/server scoped until an explicit migration and deprecation plan is approved.

## 7. Nonce semantics — mandatory correction and clarification

RFC 9449 DPoP nonces are **not one-time consumable tokens**. The same nonce may be used in multiple distinct DPoP proofs during its accepted lifetime. This matters because an Agent may make heartbeat, poll, ACK and result requests concurrently.

Therefore:
- do not atomically consume a DPoP nonce after the first request;
- do not serialize all Agent requests merely to enforce single-use nonce semantics;
- maintain a bounded validity/rotation window and accept the currently valid nonce according to the configured policy;
- require the nonce when the server has challenged the client and policy says it is required;
- do not downgrade to a proof without the required nonce;
- scope nonce validity to the Backend service/context that issued it;
- do not log nonce plaintext.

Keep these four mechanisms separate:

| Mechanism | Meaning | Replay/lifecycle rule |
|---|---|---|
| DPoP nonce | Server freshness challenge | Reusable by multiple distinct proofs while accepted |
| DPoP `jti` | Identity of one signed proof | Each proof identifier accepted at most once under the replay policy |
| Pairing challenge | Owner-authorized enrollment capability | One-time redemption |
| Enrollment idempotency key | Identity of one logical enrollment operation | Exact retries recover same result; changed binding conflicts |

Audit 081 correctly records this distinction and narrows an earlier Audit 080 statement that could be misread as requiring one-time nonce consumption. This audit adopts the corrected semantics.

## 8. Replay protection and shared storage

Every accepted proof must pass a shared atomic replay check keyed by the installation key thumbprint and proof identifier (or a bounded digest of `jti`).

Requirements:
- cryptographically validate the proof and claims before inserting replay state;
- insert replay state atomically before protected side effects;
- enforce uniqueness across Backend replicas, not just within one process;
- reject duplicate `jti` values, including concurrent submissions to separate replicas;
- size record retention from the configured maximum proof age plus future clock skew and safety margin;
- use bounded identifiers and bounded cleanup;
- fail closed on replay-store outage, timeout or ambiguous commit;
- never fall back to per-process memory or bearer-only auth.

A PostgreSQL unique constraint is the proposed authoritative baseline. Redis may be considered only after its persistence, eviction, failover and split-brain semantics are proven not to permit replay acceptance. No replay schema or implementation is present in the reviewed source.

A proof whose replay record may have committed but whose response was lost must not be reused. The Agent creates a fresh proof with a new `jti` and retries the logical operation using its independent application idempotency key where available.

## 9. Canonical URI and proxy trust

The current Backend handler checks HTTPS from `Request.url`, but this is not a DPoP canonical-URI verifier. No DPoP `htu` verification exists in the reviewed path.

Before implementing `htu`:
- configure a canonical external HTTPS origin;
- derive the expected routed path using a documented proxy path-prefix policy;
- exclude query and fragment;
- do not trust arbitrary Host, Forwarded or X-Forwarded headers;
- if forwarding headers are needed, accept them only from explicit trusted proxies after the edge removes client-supplied copies;
- test direct Backend access and every supported ingress topology;
- share literal URI normalization vectors between Go and TypeScript.

Do not independently invent URI normalization in each language. The same inputs must produce the same canonical URI and validation result.

## 10. Cross-language conformance suite — required before production routes

Create a language-neutral fixture corpus with test-only P-256 keys and exact expected outputs. Both Go and TypeScript implementations must consume the same fixtures.

### Positive cases
- valid ES256 signature and public JWK;
- valid key thumbprint binding;
- valid `ath` for exact access-token bytes;
- valid nonce-bearing proof;
- same accepted nonce used by multiple distinct valid proofs;
- valid method/URI binding through the documented proxy topology;
- accepted proof with a fresh `jti`.

### Negative cases
- invalid signature or modified signed payload;
- wrong `typ`, `alg=none`, symmetric algorithm or unsupported curve;
- private JWK member or malformed public coordinates;
- wrong thumbprint or wrong `ath`;
- missing/incorrect `htm`, `htu`, `iat`, required nonce or `jti`;
- stale/future proof outside the configured window;
- duplicate DPoP header, malformed/oversized JWT, duplicate JSON members;
- same `jti` submitted twice, including simultaneous requests to separate Backend instances;
- replay-store unavailable or commit outcome uncertain;
- hostile untrusted Host/Forwarded/X-Forwarded headers;
- nonce challenge followed by retry omitting the required nonce (must reject);
- proof with previously used `jti` but otherwise valid signature and nonce (must reject).

### Enrollment and lifecycle cases
- public key and thumbprint bound to exactly one installation credential;
- enrollment retry with exact immutable tuple succeeds idempotently using a fresh proof;
- changed key/credential/pairing challenge under same idempotency key conflicts;
- revoked credential/key cannot authenticate;
- one installation can operate only on explicitly attached child servers;
- legacy v1 bearer credential cannot access v2 installation routes;
- key rotation and revocation serialize safely with heartbeat/poll/ACK/result.

## 11. Implementation order and blockers

1. Resolve the Go/Backend enrollment contract mismatch from Audit 105/106.
2. Freeze v2 installation identity, credential, public-key and child-attachment DTOs/routes.
3. Select and pin Go and TypeScript JOSE libraries; document security review and algorithm restrictions.
4. Publish shared P-256/JWS/JWK/URI/nonce/replay conformance fixtures.
5. Implement Backend proof verification, key binding, nonce policy and shared replay ledger.
6. Implement Go key generation, DPoP signing, nonce retry and per-request fresh `jti`.
7. Add installation-scoped credentials and transactional child-attachment authorization after migration-ledger and lock-order reconciliation.
8. Run cross-language, PostgreSQL 19 multi-replica, race, fault-injection and proxy integration tests.
9. Record CI evidence and only then consider a controlled VPS test.

Do not implement DPoP as an isolated header-signing feature before the credential binding and replay store exist. A signature without key-to-credential binding and server-side replay rejection does not satisfy the target security contract.

## 12. Findings

| ID | Severity | Finding |
|---|---|---|
| DPC-107-01 | Critical | Backend Agent routes currently authenticate v1 bearer tokens and have no DPoP verification path. |
| DPC-107-02 | Critical | Go Agent sends Bearer authorization and no DPoP proof; no P-256 key or signing implementation exists in the inspected module. |
| DPC-107-03 | Critical | No active installation credential-to-JWK-thumbprint binding exists in the reviewed runtime path. |
| DPC-107-04 | Critical | No shared atomic `jti` replay ledger or fail-closed replay-store integration exists in the reviewed source. |
| DPC-107-05 | High | No cross-language cryptographic conformance corpus or DPoP test cases exist in the inspected Agent/Backend test files. |
| DPC-107-06 | High | No DPoP `htu` canonicalization against a configured external origin exists; proxy trust topology remains an implementation prerequisite. |
| DPC-107-07 | High | The Go/Backend v1 enrollment request/response mismatch remains unresolved and blocks a safe v2 enrollment integration. |
| DPC-107-08 | High | DPoP nonce must remain reusable within its accepted window; treating it as a one-time token would break concurrent Agent requests and misstate RFC 9449 behavior. |
| DPC-107-09 | Medium | Exact JOSE library choices, versions, parser limits and ECDSA/JWS interoperability behavior have not been selected or tested. |

## 13. Verification boundary

This audit inspected the named Backend and Agent source files and the existing architecture audits on their respective branches. The current handler's bearer flow and the Go client's bearer-only request construction are directly visible in source. The absence statements are limited to the inspected paths and module tree.

No Go test/build/vet, TypeScript test/typecheck/build, cryptographic vector, cross-language test, PostgreSQL 19 replay-concurrency test, reverse-proxy test, CI run, live security test or VPS deployment was executed. No claim is made that DPoP is implemented or that current v1 bearer authentication has proof-of-possession or replay resistance.

No source code, cryptographic key, secret, SQL, migration, test, CI configuration, database state or production resource was changed by this audit.

## 14. Standards references

- IETF RFC 9449 — DPoP: https://www.rfc-editor.org/rfc/rfc9449.html
- IETF RFC 7638 — JSON Web Key (JWK) Thumbprint: https://www.rfc-editor.org/rfc/rfc7638.html
- IETF RFC 7515 — JSON Web Signature (JWS): https://www.rfc-editor.org/rfc/rfc7515.html
- IETF RFC 7517 — JSON Web Key (JWK): https://www.rfc-editor.org/rfc/rfc7517.html
- IETF RFC 3986 — URI Generic Syntax: https://www.rfc-editor.org/rfc/rfc3986.html

**Final decision:** DPoP remains an architecture proposal, not an implemented security control. Preserve v1 as server-scoped bearer compatibility. Implement v2 only after enrollment contract freeze, installation/key binding, reusable nonce semantics, shared replay protection and Go/Backend conformance tests are designed as one integrated security boundary.
