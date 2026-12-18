# Community Agent Secure Communication: TLS, DPoP & Network Trust Boundary Audit

**Audit:** 098  
**Repository:** kira2000a00-art/Plague-Strike-Server  
**Branch:** fix/community-agent-owner-api  
**Status:** source-backed network and protocol security audit; target requirements and residual-risk assessment.  
**Related audits:** 080–082, 090, 093–097.  
**Scope:** HTTPS enforcement, reverse-proxy trust, public-origin reconstruction, client-IP resolution, HTTP headers, owner browser boundary, Agent authentication, DPoP design, replay protection, request limits, TLS termination, and network failure behavior.

> This audit distinguishes code visible in the repository from deployment properties that cannot be verified from source. It is not a live TLS scan, penetration test, proxy configuration review or cryptographic certification.

## 1. Executive result

The current v1 handlers enforce HTTPS at the request URL level, require exact configured HTTPS origins, validate bounded JSON request bodies, and use a trusted-proxy client-key resolver that only considers X-Forwarded-For when the TCP peer matches an explicitly configured proxy IP. The resolver walks the forwarded chain from right to left, selects the first untrusted hop and rejects malformed/overlong chains. These are useful application-layer controls.

However, repository evidence does not establish:
- the actual TLS termination point, certificate lifecycle, minimum TLS version or cipher policy;
- that the public ingress rejects plaintext HTTP and redirects safely;
- that the reverse proxy overwrites untrusted forwarding headers and cannot be bypassed;
- that the URL/protocol seen by the application is reconstructed from a trusted public-origin configuration rather than caller-controlled headers;
- that the DPoP v2 proof verifier, nonce policy and shared replay ledger exist in current runtime code;
- that Authorization, pairing secrets and cookies are redacted in proxy/APM/hosting logs;
- that production body/header/connection/time limits match the application-level body limit.

**Assessment: HIGH residual risk for production network exposure until deployment trust boundaries and v2 proof-of-possession are verified.** Current v1 is bearer-token authentication over HTTPS, not DPoP. HTTPS protects traffic in transit only when TLS is correctly configured end-to-end or terminated at a controlled trusted boundary; it does not protect a stolen bearer token, a compromised VPS, a malicious reverse proxy or dishonest Agent telemetry.

## 2. Evidence and method

Reviewed on branch fix/community-agent-owner-api:
- src/community-agent-http-handler.ts
- src/community-server-owner-http-handler.ts
- src/trusted-proxy-client-key.ts
- src/server.ts
- docs/architecture/082-community-agent-backend-agent-protocol-contract-audit.md
- docs/architecture/090-community-agent-observability-security-logging-metrics-incident-response-audit.md
- docs/architecture/097-community-agent-security-threat-model-attack-surface-analysis.md
- .github/workflows/ci.yml

The proposed v2 DPoP contract is described in audit 082 and related prior design work. Files named 080 and 081 were not found at the paths checked on this branch during this audit; their prior design claims are therefore treated only as previously recorded context, not re-verified source in this review.

### Evidence classification
- **Implemented in reviewed source:** directly visible in the inspected code.
- **Required target behavior:** a design/acceptance requirement, not a claim of implementation.
- **Unverified deployment property:** cannot be established from the reviewed repository files.
- **Not tested:** no runtime behavior or security property was exercised.

## 3. Current network-relevant implementation

### 3.1 HTTPS and origin handling

Both Agent and owner handlers:
- parse the incoming request URL;
- reject the request when url.protocol is not https:;
- validate configured allowed origins at handler construction;
- require each configured origin to be an exact HTTPS origin with no path/query/fragment;
- reject a supplied Origin that is not in the configured allowlist.

Owner handler:
- requires an authenticated session for owner routes;
- for cookie-authenticated state-changing operations, requires Origin and successful CSRF validation;
- read-only requests do not require CSRF proof;
- bearer-authenticated owner sessions follow a separate transport path.

Agent handler:
- uses bearer credential parsing for current v1 Agent authentication;
- an Origin header, when supplied, must match the allowlist; the inspected code does not require an Origin header on Agent requests;
- pairing redemption and Agent operations have rate-limit calls.

### 3.2 Body limits and content type

Both handlers define MAX_BODY_BYTES = 16 * 1024 (16 KiB), require JSON content type, reject invalid declared Content-Length values and read the request stream with an accumulated-byte limit. This is an application-level body bound.

This does not establish limits for:
- request headers or total header bytes;
- URL/request-target length;
- connection count and concurrent sockets;
- slow request bodies or idle keep-alive connections;
- reverse-proxy buffering and decompression;
- response size;
- TLS handshake resource consumption.

Those must be configured and tested at ingress/runtime boundaries.

### 3.3 Trusted client address resolver

The reviewed src/trusted-proxy-client-key.ts:
- accepts a comma-separated list of exact trusted proxy IP addresses; CIDR ranges are intentionally unsupported;
- normalizes IPv4-mapped IPv6 addresses;
- uses the TCP peer address when it is not a configured trusted proxy;
- only reads X-Forwarded-For when the TCP peer is trusted;
- rejects missing X-Forwarded-For from a trusted proxy;
- rejects chains longer than 16 entries and malformed IP values;
- walks the chain right-to-left, skipping trusted proxy hops, and returns the first untrusted address;
- fails when the chain contains no untrusted client hop.

This is a stronger pattern than trusting the leftmost forwarded address unconditionally. It is only safe if the actual network topology and proxy header behavior match the configured trust list. The source does not prove that the Backend port is unreachable directly from the public internet, that every trusted proxy overwrites/appends headers correctly, or that the configured proxy addresses are accurate in production.

### 3.4 Startup wiring

The reviewed src/server.ts wires createTrustedProxyClientKeyResolver(config.trustedProxyIps) into both handlers. It does not, by itself, prove how trustedProxyIps is supplied in production, what the ingress topology is, or whether the app is reachable through alternate network paths.

### 3.5 Current Agent authentication

The v1 handler accepts Authorization: Bearer psza_<43 base64url characters>.

The handler resolves this bearer credential to a child communityServerId and credential identity. This is a possession-based bearer secret. TLS protects it while correctly transported, but the credential remains replayable by anyone who obtains it until revoked.

Audit 082 confirms that DPoP is not implemented in the current v1 path. Do not describe the current handler as proof-of-possession authentication.

## 4. Network trust model

| Boundary | Trusted input | Untrusted input | Required enforcement |
|---|---|---|---|
| Public internet → edge proxy | Edge's own listener and certificate configuration | All client headers, URL, body and source claims | TLS, request limits, header normalization, DDoS controls |
| Edge proxy → Backend | Authenticated network peer and explicitly defined proxy metadata | Forwarding headers not overwritten/validated by edge | Private backend listener, exact proxy allowlist, trusted-origin policy |
| Backend URL/origin interpretation | Configured canonical public origin | Host, Forwarded, X-Forwarded-Host/Proto from arbitrary peers | Do not derive security-sensitive public origin from untrusted headers |
| Browser → owner API | Authenticated session and validated CSRF proof | Origin, Referer, arbitrary body/path IDs | Exact origin allowlist, CSRF, owner-scoped authorization |
| Agent VPS → Agent API | Valid credential/proof plus Backend authorization | Agent telemetry, client time, claimed process state | TLS, credential/proof validation, child authorization, freshness |
| Backend replicas → replay store | Authenticated service identity and atomic persistence | Unavailable/ambiguous replay-store result | Shared atomic replay prevention; fail closed |
| Backend → PostgreSQL | Controlled service identity and TLS/network policy | All application-supplied values | Least privilege, parameterized SQL, transaction authorization |
| Operator → deployment | Approved deployment identity | Ad hoc environment changes and unreviewed proxy config | Change control, secret custody, configuration validation |

A forwarded header is not authentication. An IP address is not owner identity. HTTPS is not authorization. DPoP is not proof that the host is uncompromised. A valid DPoP proof is not proof that the named child is attached to the installation.

## 5. TLS and HTTPS requirements

### 5.1 Required transport policy

Production deployment must:
1. Serve public owner and Agent API traffic over HTTPS only.
2. Use a currently supported TLS configuration and disable obsolete protocol versions and weak cipher suites according to the selected TLS implementation's maintained security guidance.
3. Renew certificates automatically with monitoring for expiry and failed renewal.
4. Protect private certificate keys using restricted filesystem/secret-store access.
5. Redirect HTTP to HTTPS only at the edge; never accept credentials or perform authenticated operations over plaintext HTTP.
6. Use HSTS on browser-facing production origins after confirming all relevant subdomains and deployment paths support HTTPS. Do not enable broad includeSubDomains or preload without domain-wide readiness.
7. Define whether TLS terminates at the edge or at the Backend. If TLS terminates at a proxy, use a private authenticated proxy-to-Backend path; use TLS or mTLS on that hop where the network is not fully trusted.
8. Prevent direct public access to the Backend listener when the intended architecture requires traffic through the trusted proxy.
9. Keep health/readiness endpoints from exposing secrets or internal configuration.
10. Document certificate issuer, renewal, revocation, rotation, expiry alerts and emergency replacement procedures.

### 5.2 What source review cannot prove

No reviewed repository evidence establishes:
- deployed TLS versions/cipher suites;
- certificate issuer, chain validity, expiry or renewal;
- HSTS response behavior at the real public edge;
- HTTP-to-HTTPS redirect behavior;
- TLS between proxy and application;
- certificate/private-key storage or rotation;
- firewall/security-group restrictions;
- whether a direct application listener is publicly reachable.

These require deployment configuration review and live external validation. Do not mark TLS deployment controls complete from the application handler's HTTPS URL check alone.

### 5.3 TLS termination and request scheme

The handler checks the protocol of request.url. Correctness depends on how the HTTP adapter constructs that URL. This source review does not establish whether the adapter derives scheme/host from a fixed configured public origin, a trusted proxy signal, or raw request headers.

Required implementation/deployment contract:
- configure a canonical public HTTPS origin explicitly;
- trust forwarded scheme/host only from the exact configured proxy chain;
- strip client-supplied Forwarded, X-Forwarded-Host/Proto and related headers at the edge, then set canonical values;
- reject ambiguous or duplicate forwarding metadata;
- do not allow an untrusted Host header to alter absolute URLs, DPoP htu validation, origin checks, redirects or security links;
- test direct-to-app and through-proxy requests separately.

The trusted client-IP resolver does not automatically establish trust for scheme, host or origin reconstruction. These are separate trust decisions.

## 6. Reverse-proxy and forwarded-header security

### 6.1 Current positive control

The resolver does not blindly trust X-Forwarded-For from arbitrary peers. It uses the socket peer address and exact configured trusted proxy addresses, then validates the forwarded chain. This is a sound source-level foundation for rate-limit client identity.

### 6.2 Residual risks

- Exact proxy IP configuration may drift as infrastructure changes.
- A proxy may preserve attacker-supplied X-Forwarded-For instead of safely appending/replacing it.
- The Backend may be reachable directly, bypassing the trusted proxy.
- Trusted proxy ranges are unsupported; operators may be tempted to add overly broad entries or implement unsafe workarounds.
- Client IP is only a rate-limit/observability key; it must not become an authorization factor.
- Source code does not establish how malformed resolver errors map to HTTP status or whether they are safely logged.
- No evidence establishes equivalent trust handling for Forwarded, X-Forwarded-Proto, X-Forwarded-Host, X-Real-IP or vendor-specific headers.

### 6.3 Required proxy contract

- The proxy must remove inbound forwarding headers from the client before setting its own trusted values.
- If multiple trusted proxies exist, each hop must follow one documented append/replace policy.
- Backend must accept proxy metadata only when TCP peer is an exact configured trusted proxy.
- Backend listener should be private or firewall-restricted to the configured proxy addresses.
- Trust configuration must be validated at startup; unknown/empty production configuration must not silently widen trust.
- Proxy IP changes require reviewed configuration updates and deployment verification.
- Do not trust X-Forwarded-For for account authorization, fraud decisions or permanent bans without independent controls.
- Add integration tests for spoofed leftmost values, multiple trusted hops, untrusted direct peers, malformed entries, IPv4-mapped IPv6 and maximum chain length.

## 7. Origin, Host and browser security

### 7.1 Origin policy

The handlers validate the configured allowlist as exact HTTPS origins. A supplied disallowed Origin is rejected. Cookie-authenticated owner mutations require Origin and CSRF validation.

Required additional guarantees:
- configured owner UI origins must be exact and environment-specific;
- no wildcard or suffix matching;
- no substring checks;
- reject null Origin for cookie-authenticated state-changing requests;
- ensure the CSRF token is bound to the authenticated session and cannot be reused across accounts;
- define bearer-session CSRF behavior explicitly; do not assume every bearer token is safe merely because it is not a cookie;
- use secure cookie attributes (Secure, HttpOnly, appropriate SameSite, narrow Domain/Path) at the session issuer;
- verify CORS policy separately; CORS is not CSRF protection and does not replace server-side authorization.

### 7.2 Host-header and URL confusion

The inspected handler validates request.url protocol and configured Origin but the repository evidence reviewed here does not establish the full HTTP adapter and ingress Host handling.

Required:
- fixed canonical public origin in deployment configuration;
- reject unexpected Host values at edge and/or application adapter;
- do not build reset links, redirects, absolute callback URLs or DPoP htu from an arbitrary Host header;
- reject duplicate/conflicting Host and forwarding headers at ingress;
- test default ports, IPv6 authorities, percent-encoding, path normalization, query strings and proxy prefix rewrites.

## 8. DPoP v2 network contract — target, not current implementation

The proposed v2 contract in audit 082 requires a separate /v2 route family and Authorization: DPoP credentials. It explicitly says not to reinterpret v1 bearer credentials as installation credentials and not to permit downgrade from DPoP-bound credentials to Bearer.

### 8.1 Proof validation requirements

For every protected v2 request, Backend must validate:
1. exactly one bounded DPoP proof header;
2. expected JWT type and alg=ES256;
3. public P-256 JWK and valid signature;
4. JWK thumbprint against the active installation key binding;
5. htm against the actual HTTP method;
6. htu against the canonical externally visible request URI under an explicit trusted-proxy policy;
7. iat against a bounded accepted clock window;
8. ath against the presented access token;
9. nonce according to the documented nonce policy;
10. unique jti replay reservation using shared atomic storage;
11. active credential, installation state and key version;
12. child attachment and operation authorization for child-scoped routes.

Use a maintained JOSE implementation and fixed test vectors. Do not hand-roll elliptic-curve signature validation, JWK thumbprints or JWT parsing.

### 8.2 Canonical URI and proxy implications

DPoP htu validation is especially sensitive to proxy configuration. If the client signs the public URI but Backend compares against an internal HTTP URI, legitimate requests fail. If Backend trusts arbitrary forwarded host/scheme values, an attacker may influence the URI used for proof validation.

Required design:
- one canonical public HTTPS origin per deployment;
- explicit proxy trust for host/scheme metadata, separate from client-IP trust;
- deterministic path normalization policy;
- reject ambiguous forwarding chains and duplicate values;
- define treatment of default ports, percent-encoding, path prefixes and query components according to the selected RFC/JOSE implementation;
- do not silently normalize two distinct external request targets into one authorization identity;
- maintain integration tests through the real proxy topology.

### 8.3 Replay and nonce semantics

Keep these distinct:
- pairing challenge: one-time enrollment capability;
- enrollment idempotency key: one logical enrollment across retries;
- DPoP jti: unique per proof attempt;
- DPoP nonce: server-issued freshness challenge according to a reusable bounded-validity policy;
- command idempotency key: one logical owner command operation.

A retry after network failure uses a fresh DPoP proof and new jti, but preserves the logical idempotency key and immutable request fingerprint.

Replay storage must be shared across Backend replicas and atomic. If replay storage is unavailable or commit outcome is ambiguous, do not execute the protected operation. A local in-memory cache is insufficient for multi-replica protection. The accepted nonce may be reusable during its documented validity window; it must not be confused with one-time jti replay prevention.

### 8.4 No downgrade

- Keep v1 bearer routes isolated as legacy.
- Keep v2 routes and credentials distinct.
- A v2 installation credential must never authenticate via v1 Bearer.
- A v1 token must never acquire sibling-child or parent-installation scope.
- Capability negotiation is informational; it cannot authorize a weaker protocol than the credential's bound protocol.
- Version mismatch, unsupported proof type or invalid proof must fail closed, not fall back to Bearer.

## 9. HTTP headers and request framing

Required edge and application policy:
- reject malformed, duplicated or conflicting security-sensitive headers;
- enforce strict header count and total header byte limits;
- reject ambiguous Content-Length/Transfer-Encoding combinations at the first HTTP parser/edge;
- disable unsafe request smuggling paths by keeping proxy and application HTTP parsing behavior aligned;
- cap URL/request-target length;
- cap JSON body size before buffering and enforce the same or stricter limit at ingress;
- reject unsupported content encodings unless decompression limits are explicit;
- set appropriate security response headers on browser-facing responses;
- use Cache-Control: no-store for pairing, enrollment, credential and owner-sensitive responses;
- prevent caching of Authorization-bearing Agent responses;
- do not place credentials, pairing codes, nonce secrets or tokens in URLs/query strings;
- ensure error responses never expose stack traces, SQL details, internal hostnames or proof-validation internals.

The inspected handlers set several response security headers and bound JSON body size. This audit does not infer that the reverse proxy enforces equivalent request framing or header limits.

## 10. Secret transport and logging

Sensitive values include:
- v1 Agent bearer credential;
- owner session cookies and bearer tokens;
- CSRF tokens;
- pairing code;
- future installation access token;
- DPoP proof JWT;
- private key and recovery secrets;
- database connection credentials;
- TLS private keys.

Required:
- never log Authorization headers or raw request/response bodies by default;
- redact secrets in proxy, load balancer, APM, tracing, crash reports and support bundles;
- do not place secrets in URL paths or query strings;
- do not expose secrets in process command-line arguments;
- use protected host storage for Agent secrets;
- use a separate secret manager or protected filesystem for TLS keys and production credentials;
- use opaque IDs in logs, not secret digests or raw credentials;
- test redaction with synthetic canary values across every log path.

Audit 090 explicitly found that the repository did not establish reverse-proxy/APM redaction, log forwarding or external retention behavior. Absence of request logging in a handler is not proof that upstream infrastructure does not log the same headers.

## 11. Network failure and availability behavior

| Failure | Required behavior |
|---|---|
| TLS certificate invalid/expired | Client refuses connection; alert and repair certificate; no plaintext fallback |
| Backend direct request from untrusted peer | Do not trust forwarded headers; ideally network path is blocked |
| Trusted proxy omits X-Forwarded-For | Fail closed for trusted-client resolution; alert configuration issue |
| Malformed/oversized forwarding chain | Reject request safely; bounded error and no fallback to caller value |
| Proxy metadata unavailable | Do not reconstruct public origin from arbitrary Host/Forwarded headers |
| DPoP replay store unavailable | Fail closed; protected operation is not executed |
| DPoP proof invalid | Reject; no Bearer downgrade |
| Rate-limit store unavailable | Explicitly fail closed for enrollment, credential lifecycle and other abuse-sensitive operations |
| Backend-to-DB TLS/connection failure | No partial authorization mutation; bounded retry only where idempotent |
| Agent connection timeout | Preserve command execution uncertainty; do not assume process stopped |
| Proxy/backend timeout after command commit | Agent retries logical operation with fresh proof and same idempotency fingerprint |
| Certificate/key rotation | Overlap only according to documented controlled rotation; revoke old key after proof of new key |
| Clock skew | Bounded policy and monitored time synchronization; do not silently widen proof acceptance window |

## 12. Prioritized risk register

Severity is a qualitative engineering priority, not a CVSS score and not a claim that exploitation has occurred.

| ID | Severity | Risk | Required treatment |
|---|---|---|---|
| NET-098-01 | Critical | TLS termination, certificate and public ingress behavior are not established | Verify actual edge config and live TLS; enforce HTTPS-only |
| NET-098-02 | Critical | Current Agent auth is replayable v1 Bearer, not DPoP | Protect/revoke v1 secrets; implement separate v2 DPoP |
| NET-098-03 | Critical | Canonical public origin/Host/scheme trust for future DPoP htu is not established | Fixed public origin and trusted proxy scheme/host policy |
| NET-098-04 | High | Backend direct reachability could bypass proxy trust boundary | Private listener/firewall and direct-path tests |
| NET-098-05 | High | X-Forwarded-For safety depends on actual proxy overwrite/append behavior | Document, configure and test every proxy hop |
| NET-098-06 | High | Proxy/APM secret redaction is unverified | Canary-secret tests and centralized redaction |
| NET-098-07 | High | No current v2 shared DPoP replay enforcement | Shared atomic replay store; fail closed |
| NET-098-08 | High | Browser Origin/CSRF controls do not establish complete cookie/CORS policy | Verify session cookie attributes and CORS separately |
| NET-098-09 | High | Request header, connection and timeout bounds are not established | Edge-level limits and slow-client tests |
| NET-098-10 | High | TLS proxy-to-Backend hop and private network controls are unknown | Verify encryption/authentication or isolated trusted network |
| NET-098-11 | Medium | Exact proxy IP list can drift and resolver supports no CIDR | Operational config validation and change procedure |
| NET-098-12 | Medium | Duplicate/ambiguous forwarding and HTTP framing behavior not tested | Parser/proxy integration and request-smuggling tests |
| NET-098-13 | Medium | Time synchronization policy for DPoP not implemented/verified | Monitor clock drift and enforce narrow documented window |
| NET-098-14 | Medium | Certificate rotation/expiry incident workflow not evidenced | Automated renewal, expiry alerts and tested emergency rotation |

## 13. Required verification programme

### 13.1 Live TLS and ingress checks
- Verify certificate chain, hostname, expiry and renewal automation for every public API origin.
- Verify minimum TLS version and approved cipher policy.
- Verify HTTP cannot reach authenticated endpoints or transmit credentials.
- Verify redirect behavior does not reflect an attacker-controlled Host.
- Verify HSTS behavior on the real browser-facing origin.
- Verify Backend listener is not reachable from untrusted networks.
- Verify proxy-to-Backend transport and network ACLs.

### 13.2 Proxy trust integration tests
- Direct untrusted TCP peer supplies forged X-Forwarded-For: ignored.
- Trusted proxy supplies valid single-hop chain: correct client selected.
- Multi-proxy chain: right-to-left trust algorithm selects first untrusted hop.
- Trusted proxy missing X-Forwarded-For: fail closed.
- More than 16 hops: rejected.
- Invalid IP, whitespace, empty list element, duplicate/array header: rejected or handled under explicit deterministic policy.
- IPv4-mapped IPv6 normalization works.
- A caller cannot spoof source IP for owner authorization or installation ownership.
- Unexpected Forwarded/X-Forwarded-Proto/X-Forwarded-Host cannot influence canonical URI.

### 13.3 HTTP parser and resource tests
- Oversized JSON body rejected even without Content-Length.
- Invalid/duplicate Content-Length and Transfer-Encoding combinations rejected at ingress.
- Oversized headers and request-target rejected.
- Slow body and idle connection limits enforced.
- Unsupported content encoding rejected or bounded after decompression.
- Concurrent connection and per-IP/account limits remain bounded.
- Error paths do not echo secret-bearing input.

### 13.4 Browser/session tests
- Cookie mutations without Origin rejected.
- Null, malformed, disallowed and deceptive lookalike origins rejected.
- CSRF token from another session/account rejected.
- Cookie attributes verified from actual Set-Cookie response.
- CORS preflight and credentialed response behavior tested independently from CSRF.
- Bearer-session mutation policy explicitly tested.

### 13.5 DPoP conformance tests before v2 rollout
- ES256/P-256 signature and RFC 7638 thumbprint test vectors.
- Wrong htm, htu, ath, iat, nonce and key thumbprint rejected.
- Duplicate DPoP header and oversized JWT rejected.
- Same jti replayed against same and different Backend replicas rejected.
- Replay-store unavailable/ambiguous commit prevents protected operation.
- Every HTTP retry uses fresh proof and preserves logical idempotency fingerprint.
- Public URI behind proxy validates; forged forwarded host/scheme does not.
- v2 credentials cannot authenticate through v1 Bearer routes.

## 14. Implementation sequence

1. **Deployment inventory:** document actual public DNS, edge proxy, Backend listener, TLS termination, proxy-to-app path, firewall and trusted proxy IPs.
2. **Ingress hardening:** enforce TLS, strict Host policy, forwarding-header normalization, request/header/connection limits and private Backend listener.
3. **Proxy trust tests:** exercise exact configured chain, spoofed headers, direct access and malformed inputs.
4. **Secret redaction:** test application, proxy, APM, hosting and support logging with synthetic secrets.
5. **Origin/session review:** verify canonical public origin, cookie attributes, CSRF and CORS.
6. **V2 DPoP implementation:** separate routes and credentials, ES256 verification, canonical URI policy, shared replay ledger and fail-closed semantics.
7. **Integration verification:** real proxy topology, multi-replica replay tests, failure injection and load tests.
8. **Canary rollout:** only after prior gates pass; preserve v1 as explicitly scoped legacy until a reviewed deprecation plan.
9. **Operational readiness:** certificate expiry alerts, proxy configuration drift detection, incident runbooks and recovery exercises.

Do not change production proxy, firewall, TLS or secret settings based solely on this audit document. Review the actual deployment and obtain explicit approval for operational changes.

## 15. External standards and references

- RFC 9449 — OAuth 2.0 Demonstrating Proof of Possession (DPoP): https://www.rfc-editor.org/rfc/rfc9449.html
- RFC 7638 — JSON Web Key (JWK) Thumbprint: https://www.rfc-editor.org/rfc/rfc7638.html
- RFC 9110 — HTTP Semantics: https://www.rfc-editor.org/rfc/rfc9110.html
- RFC 8446 — The Transport Layer Security (TLS) Protocol Version 1.3: https://www.rfc-editor.org/rfc/rfc8446.html
- RFC 6797 — HTTP Strict Transport Security (HSTS): https://www.rfc-editor.org/rfc/rfc6797.html
- RFC 7239 — Forwarded HTTP Extension: https://www.rfc-editor.org/rfc/rfc7239.html

Standards links define protocol behavior; they do not prove this repository or any deployed environment conforms to them.

## 16. Verification limits and non-claims

- Confirmed the 098 target file did not exist on the reviewed branch before creation.
- Reviewed current Agent/owner handlers, trusted proxy client-key resolver, server startup wiring, audit 082, audit 090, audit 097 and CI workflow references.
- The checked paths did not expose a complete production ingress/proxy/TLS deployment configuration.
- No live DNS, TLS endpoint, reverse proxy, firewall, production host or cloud account was accessed.
- No live DPoP implementation was found in the reviewed v1 path; v2 requirements remain design/target requirements.
- No code, SQL, migration, CI configuration, deployment, proxy, TLS, firewall or VPS setting was changed.
- No tests, build, typecheck, CI, live TLS scan, penetration test, fuzz test or load test was run.
- No production security sign-off is implied.

## Final decision

The current Backend has useful application-level HTTPS checks, exact HTTPS origin allowlists, bounded JSON bodies and a careful exact-IP trusted-proxy client resolver. These controls do not prove that the deployed TLS/proxy boundary is correctly configured, nor do they make v1 bearer credentials replay-resistant.

Before production exposure, verify TLS termination and private ingress, canonical Host/scheme handling, proxy header normalization, secret redaction and resource limits. Before v2 rollout, implement DPoP with strict canonical public-URI validation, shared atomic replay protection and no downgrade to Bearer. Keep client IP strictly as a bounded rate-limit/observability input, never as authentication or owner authorization.
