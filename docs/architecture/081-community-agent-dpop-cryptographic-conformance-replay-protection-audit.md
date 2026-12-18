# Community Agent DPoP Cryptographic Conformance and Replay Protection Audit

**Status:** Design audit; implementation pending.
**Branch:** `fix/community-agent-owner-api`.
**Depends on:** audit 080 (DPoP v2 enrollment and proof-of-possession design).
**Scope:** RFC 9449 proof validation, URI binding behind reverse proxies, nonce semantics, `jti` replay protection, access-token binding, shared-store behavior, and cross-language conformance.
**Out of scope:** implementing DPoP routes, selecting the final proxy product, writing migrations, or deploying services.

## 1. Executive findings

1. RFC 9449 requires each HTTP request to carry a unique DPoP proof. The proof has a required `typ=dpop+jwt`, an asymmetric algorithm, a public-only JWK, and the claims `jti`, `htm`, `htu`, and `iat`. When an access token is presented, `ath` is required; when the server has supplied a nonce, the proof must contain that nonce.
2. **A DPoP nonce is not a single-use token.** RFC 9449 explicitly permits clients and servers to reuse the same nonce. Replay prevention is based on proof freshness and unique `jti` handling. Audit 080's wording about atomically consuming an RFC DPoP nonce must therefore be narrowed: atomic one-time consumption applies to the *pairing challenge* and any separately defined one-time enrollment capability, not to the reusable RFC DPoP nonce itself.
3. Strict `htu` validation behind a reverse proxy requires a configured canonical public origin or a rigorously trusted proxy boundary. Arbitrary client-supplied `Host`, `Forwarded`, or `X-Forwarded-*` headers must never determine the URI used for verification.
4. RFC 9449 requires short proof acceptance windows. It describes storing `jti` values as a replay defense, but the deployment must deliberately choose and implement its replay policy. For this multi-replica Backend, strict replay prevention requires a shared atomic uniqueness mechanism; process-local caches are insufficient.
5. The `ath` claim is the base64url-encoded SHA-256 digest of the ASCII bytes of the exact presented access-token value. It is not a hash of a decoded token, JSON representation, or Authorization header.
6. RFC 9449 does not sign the request body or arbitrary headers. HTTPS remains mandatory; application authorization and body validation remain independent controls.

No DPoP runtime implementation, migration, Go Agent code, test suite, CI workflow, database, or VPS was changed. No tests were run. This is a design audit, not proof of cryptographic implementation.

## 2. Normative validation profile

Required DPoP protected header:
- `typ` exactly `dpop+jwt`;
- `alg` from an explicit asymmetric allowlist; for the current proposal, exactly `ES256`;
- `jwk` containing only the public P-256 key material (`kty=EC`, `crv=P-256`, `x`, `y`); reject private `d` and unexpected private parameters.

Required claims:
- `jti`: unique proof identifier. RFC 9449 says at least 96 bits of pseudorandom data or a UUIDv4 is a suitable construction;
- `htm`: exact HTTP method of the request;
- `htu`: target URI without query and fragment;
- `iat`: proof creation time;
- `ath`: required whenever the DPoP proof accompanies an access token;
- `nonce`: required whenever the server has supplied a nonce that the client is expected to use.

Validation sequence (fail closed):
1. Enforce HTTPS at the trusted edge and between proxy/backend according to deployment policy.
2. Reject duplicate DPoP header fields; parse exactly one compact JWT with strict size limits.
3. Validate JOSE header shape, `typ`, `alg`, public JWK shape, and allowed curve before accepting the signature.
4. Verify ES256 signature over the exact compact-JWT signing input.
5. Verify `htm` against the actual method.
6. Derive the expected canonical target URI from trusted deployment configuration and the routed request path; compare normalized values according to RFC 9449 / RFC 3986 rules.
7. Validate `iat` against a small configured proof-age/future-skew window, or use server-issued nonce freshness as the primary time source. Do not silently widen the window when clocks drift.
8. If a nonce was issued and is required by policy, require the exact current/accepted nonce. Never downgrade to a proof without nonce after a nonce challenge.
9. Compute `ath = BASE64URL(SHA-256(ASCII(access_token)))` and compare in constant time where the implementation permits.
10. Compute the RFC 7638 SHA-256 JWK thumbprint and verify it matches the key bound to the active installation credential.
11. Apply the shared replay policy to `jti`.
12. Only then perform installation authentication, installation/key/credential state checks, child attachment authorization, process-generation checks, and operation-specific validation. DPoP alone is not authorization.

## 3. `htu` canonicalization and reverse-proxy trust

### 3.1 Required URI profile

RFC 9449 defines `htu` without query and fragment. The receiver should apply syntax-based and scheme-based normalization as described by RFC 3986 before comparison. The profile must be identical in the Go Agent and Backend.

For this project, define one canonical external HTTPS origin per Agent API deployment, for example a configured value such as `https://agent-api.example.invalid` in deployment configuration (placeholder only; not a real endpoint). The verifier constructs the expected URI from:
- the configured canonical origin;
- the externally routed path, after a documented path-prefix policy;
- no query or fragment.

Do not allow a request parameter or untrusted Host header to select the expected origin. Do not silently accept both internal proxy and external public origins.

### 3.2 Proxy boundary requirements

Before implementation, document the exact ingress topology:
- which proxy terminates public TLS;
- whether proxy-to-Backend traffic is HTTPS or a protected private transport;
- which proxy IPs/networks are trusted;
- whether the proxy removes inbound `Forwarded` and `X-Forwarded-*` headers before setting its own;
- whether multiple proxy hops exist and which hop is authoritative;
- how path prefixes are added/removed;
- whether direct Backend access is blocked.

Safe default: use a statically configured canonical public origin and do not derive scheme/host from forwarding headers. If dynamic forwarding headers are unavoidable, accept them only from an explicit trusted-proxy allowlist after the edge strips client-supplied copies; validate host and scheme against an allowlist. An arbitrary Internet client must not be able to make the verifier believe that a request arrived at a different origin.

The inspected owner HTTP handler constructs a URL from the Fetch `Request.url` and requires HTTPS, but it is not the Agent DPoP verifier. The current audit did not establish the complete Agent ingress/proxy configuration or prove which forwarding headers are trusted. That remains an implementation discovery item, not a verified vulnerability.

### 3.3 URI test cases

Go and Backend must share test vectors for:
- default HTTPS port versus explicit `:443`;
- host case normalization;
- percent-encoding normalization and encoded unreserved characters;
- dot-segment normalization;
- empty path versus `/`;
- path prefix rewriting at the proxy;
- query and fragment exclusion from `htu`;
- Unicode/IDN host handling (prefer ASCII A-label canonical host configuration);
- rejected HTTP scheme, unexpected port, userinfo, malformed URI, unexpected host;
- hostile `Host`, `Forwarded`, `X-Forwarded-Host`, and `X-Forwarded-Proto` values from an untrusted source.

Do not invent a custom canonicalization algorithm independently in Go and TypeScript. Pin the URI profile and make both implementations pass the same literal vectors.

## 4. Nonce lifecycle — correction to audit 080

RFC 9449 nonce behavior:
- the server may issue a nonce in `DPoP-Nonce`;
- the client is expected to use the latest nonce supplied by that server;
- the server may retain a window of recent nonce values to handle transient client/server disagreement;
- the same nonce may be used by multiple requests and accepted multiple times;
- when a nonce is required, a proof without it must be rejected (no nonce downgrade).

Therefore:
- **Do not mark a DPoP nonce as consumed after one request.**
- **Do not serialize all Agent requests solely to enforce one-time nonce use.**
- Use a nonce validity window and overlap/rotation policy that supports concurrent heartbeat/poll/ACK/result calls.
- Return the next nonce on a response when appropriate; responses carrying nonce values should be uncacheable.
- Scope nonce values to the issuing Backend service/installation or another explicit server context; never accept a nonce issued by an unrelated service.
- Keep nonce values opaque and high entropy. Store only a digest if persistence is required.
- If nonce state is lost during restart, issue a new nonce and use a defined challenge/retry flow; do not fall back to bearer-only authentication.

Separate concepts:
- DPoP nonce: freshness challenge; reusable within its accepted lifetime.
- Pairing challenge: owner-authorized enrollment capability; one-time redemption and atomic state transition.
- DPoP `jti`: unique proof identifier; a proof must not be accepted twice under the configured replay policy.
- Enrollment idempotency key: identifies the logical enrollment operation across fresh proof retries.

## 5. `jti` replay protection and distributed storage

### 5.1 Recommended key and atomicity

For this deployment, use a replay key derived from:
- installation public-key thumbprint (`jkt`);
- `jti` (or its bounded SHA-256 digest).

Enforce uniqueness atomically across all Backend replicas. A PostgreSQL unique constraint in an authoritative replay ledger is the simplest durable baseline and fits the project's PostgreSQL-first requirement. Insert the replay record in a short transaction; a uniqueness conflict means replay and must reject the request. The record should be created only after cryptographic and claim validation, but before any protected side effect. If the subsequent operation fails, consuming that proof is acceptable: the client retries with a fresh proof and the same logical operation idempotency key where that operation supports it.

If Redis is later chosen for throughput, require an atomic `SET key value NX PX ttl`-equivalent operation and document persistence, eviction, replication, failover, and split-brain behavior. A Redis failover that loses recent replay keys can re-accept proofs. If the system cannot prove replay state continuity, fail closed during uncertainty or retain PostgreSQL as the authoritative replay ledger. Do not claim Redis replication alone guarantees zero replay after failover.

### 5.2 Retention

Set replay-record TTL from the verifier's maximum accepted proof age plus maximum allowed future skew and a small operational safety margin. The exact values must be selected as one protocol configuration and shared by every replica; this audit does not invent a production time window.

Reject oversized `jti` values before storage. Store a fixed-length digest rather than attacker-controlled arbitrary strings. Cleanup must be bounded and must not delete entries while a proof could still be accepted.

### 5.3 Failure behavior

- Replay store unavailable, timeout, or ambiguous commit result: do not process the protected operation.
- If replay insertion commit acknowledgement is lost, do not reuse that DPoP proof. Retry the logical request with a fresh proof and the same operation idempotency key.
- Never fall back to in-memory replay tracking on one replica.
- Never fall back to bearer-only authentication.
- Emit safe metrics for replay hits, invalid proof, stale proof, nonce challenge, and replay-store failures; never log JWTs, access tokens, nonce plaintext, or pairing secrets.

## 6. Access-token binding and cryptographic details

- The `ath` input is the exact ASCII token value from the DPoP Authorization scheme, excluding the scheme prefix and surrounding HTTP syntax.
- SHA-256 output is base64url-encoded without padding per JWS base64url conventions.
- The public-key binding is the RFC 7638 JWK thumbprint over the required canonical JWK members; for EC P-256 this includes `crv`, `kty`, `x`, and `y` in canonical thumbprint input.
- Compare expected thumbprint and `ath` without data-dependent early exit where practical.
- Reject algorithm confusion, symmetric algorithms, `none`, unsupported curves, malformed coordinates, private JWK members, duplicate JSON members, unexpected critical JOSE headers, invalid signature lengths, and malformed compact JWTs.
- Enforce bounded header/JWT sizes and bounded JSON nesting before cryptographic work.
- Do not implement ES256 with ad hoc ECDSA encoding. Confirm that the Go and Backend JWT libraries agree on JWS ECDSA signature representation and reject non-conforming encodings.

## 7. Cross-language conformance suite

Create a language-neutral fixture set before implementing production routes. Each fixture should contain:
- test-only P-256 private/public key;
- exact compact DPoP JWT;
- exact HTTP method and external URL;
- exact access-token test value where applicable;
- expected canonical `htu`;
- expected thumbprint and `ath`;
- expected validation result and stable failure reason.

Positive cases:
- valid ES256 proof without access token for enrollment only if the enrollment profile explicitly permits it;
- valid ES256 proof with correct `ath`;
- valid nonce-bearing proof;
- URI equivalence only for RFC-sanctioned normalization cases;
- valid proof through the documented trusted-proxy topology.

Negative cases:
- invalid signature, changed payload after signing, wrong key thumbprint;
- wrong `typ`, `alg=none`, symmetric `alg`, wrong curve, private JWK member;
- missing/incorrect `jti`, `htm`, `htu`, `iat`, `ath`, or required nonce;
- stale/future proof outside configured window;
- query/fragment incorrectly included in `htu`;
- duplicate DPoP header;
- same `jti` presented twice to one replica and concurrently to two replicas;
- replay-store unavailable or commit outcome uncertain;
- untrusted proxy headers attempting to alter expected origin;
- nonce reused by several distinct valid proofs within its allowed lifetime (must be accepted);
- proof with a previously used `jti` (must be rejected);
- nonce challenge followed by retry without nonce (must be rejected).

Concurrency tests must use separate Backend instances/connections and barriers. Assert exactly one successful replay-ledger insertion for concurrent identical `(jkt,jti)` and zero protected side effects for rejected duplicates.

## 8. Implementation gates

Before production implementation:
1. Approve the correction to audit 080: RFC DPoP nonce is reusable; pairing challenge redemption remains one-time.
2. Record the canonical public Agent API origin and exact reverse-proxy trust model.
3. Select one URI normalization profile and commit shared Go/Backend test vectors.
4. Select proof age/future-skew values and derive replay retention from them.
5. Select PostgreSQL authoritative replay ledger for initial implementation, unless a Redis failure model is fully specified and tested.
6. Define nonce rotation/overlap behavior for concurrent Agent requests and restart.
7. Implement cross-language conformance tests before route integration.
8. Add two-replica replay tests and fail-closed storage outage tests.
9. Verify the production proxy strips untrusted forwarding headers and Backend cannot be reached through an untrusted path.

## 9. Source references

- RFC 9449, Sections 4.2–4.3: JWT structure and validation; `htu` omits query/fragment and URI normalization is recommended.
- RFC 9449, Sections 8–9: nonce exchange and resource-server nonce challenge.
- RFC 9449, Section 11.1: proof freshness, optional `jti` replay tracking, bounded identifiers, server nonce behavior.
- RFC 9449, Section 11.3: nonce downgrade prohibition.
- RFC 9449, Section 11.7: DPoP does not sign request body or general headers.
- RFC 7638: JWK Thumbprint.
- RFC 3986: URI normalization.
- Official RFC text: https://www.rfc-editor.org/rfc/rfc9449.html
- RFC 7638: https://www.rfc-editor.org/rfc/rfc7638.html
- RFC 3986: https://www.rfc-editor.org/rfc/rfc3986.html

## 10. Verification record

- Reviewed Backend audit 080 on `fix/community-agent-owner-api`.
- Inspected the current owner HTTP handler's request URL and HTTPS enforcement; this is not the future Agent DPoP verifier.
- Attempted to locate current Agent handler/proxy configuration in the branch; the full Agent ingress trust chain was not established in this audit.
- Reviewed the IETF RFC 9449 primary source, including proof syntax, validation, nonce behavior, replay considerations, and request integrity.
- No runtime code, migrations, DTOs, Go Agent implementation, tests, CI, database, or live VPS changed.
- No tests or builds were run.
- CI status is not established by this document.
