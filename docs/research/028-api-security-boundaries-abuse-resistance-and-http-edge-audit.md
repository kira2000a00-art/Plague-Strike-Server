# Research 028 — API Security Boundaries, Abuse Resistance and HTTP Edge Audit

**Project:** Plague-Strike Zombie (PSZ)  
**Status:** source audit and architecture recommendations only; no production security change or penetration test performed  
**Repository baseline audited:** commit 0ecadd97ff477cfe1041d73678822b7d1a0bd34d (Research 027 head)  
**Engine baseline:** Unreal Engine 5.8 remains fixed.  
**Scope:** current Node.js HTTP API, Fetch router, Steam authentication, session and account-link handlers, trusted proxy client identity, PostgreSQL rate limiters, service-to-service reservation gateway, and the boundary between application code and deployment infrastructure.

## 1. Executive summary

The inspected backend already has a meaningful set of defensive controls:

- fixed public HTTPS origin; request Host and forwarded-proto are not used to construct the canonical Fetch Request URL;
- trusted-proxy-aware client identity resolver that ignores forwarded headers from untrusted peers and walks a validated proxy chain right-to-left;
- bounded HTTP headers, request body, request/header timeouts, keep-alive and header count;
- exact HTTPS CORS allowlist, explicit methods and request headers, credentialed CORS without wildcard origins;
- Steam login, session and account-link handlers enforce method/path checks, JSON content type, bounded bodies, strict request fields and explicit error handling;
- browser cookie sessions use Secure, HttpOnly and __Host- cookie prefix; cookie-authenticated mutations use session-bound CSRF verification;
- native/Bearer and browser/Cookie transports are distinguished;
- PostgreSQL-backed shared rate limiters are composed for Steam authentication, session operations and account linking;
- account-link operations derive canonical account/session context from authenticated server-side state;
- internal reservation issuance has a distinct HMAC-authenticated gateway and resolves trusted identity/allocation server-side;
- health liveness and readiness are separate.

The source audit did **not** establish that the API is production-deployed or externally penetration-tested. Several deployment-critical controls are outside this repository or not proven by source alone: public TLS termination, ingress/network ACLs, reverse-proxy behavior, WAF/DDoS controls, DNS, certificate lifecycle, provider-side rate limits, production logging/alerting, and real multi-instance load behavior.

The most important next steps are to make the security boundary explicit and testable end-to-end, not to add a generic security product prematurely.

## 2. Audit scope and evidence

Audited source and tests at the baseline commit:

- `src/node-api-server.ts`, `src/node-api-server.test.ts`
- `src/api-http-application.ts`, `src/api-http-application.test.ts`
- `src/steam-auth-http-handler.ts`, `src/steam-auth-http-handler.test.ts`
- `src/session-http-handler.ts`, `src/session-http-handler.test.ts`
- `src/account-identity-link-http-handler.ts`, `src/account-identity-link-http-handler.test.ts`
- `src/trusted-proxy-client-key.ts`, `src/trusted-proxy-client-key.test.ts`
- `src/postgres-api-runtime.ts`
- `src/postgres-steam-auth-rate-limiter.ts`
- `src/postgres-session-rate-limiter.ts`
- `src/postgres-account-link-rate-limiter.ts`
- `src/service-request-auth.ts`, `src/reservation-issue-gateway.ts`
- `src/server-config.ts`, `src/server.ts`, `src/csrf-protection.ts`
- `docs/architecture/018-unified-http-application-router.md`
- `docs/architecture/020-node-http-listener-adapter.md`
- `docs/architecture/022-api-process-bootstrap.md`
- `package.json`, `.github/workflows/ci.yml`

This is a static source/document/test review. It is not a dynamic scan, fuzz test, external penetration test, production configuration review, cloud account review, or proof of absence of vulnerabilities.

## 3. HTTP edge and request parsing

### 3.1 Canonical origin and request target

The Node adapter requires an exact HTTPS `publicOrigin`. It rejects a non-origin URL, a path, credentials, query or fragment. For each request it rejects request targets that are not origin-form paths beginning with one slash, constructs a URL against the configured public origin, and rejects any resulting origin mismatch.

This prevents the application from deriving its canonical URL from an attacker-controlled Host or forwarded-proto header. The hosting layer must still terminate TLS correctly; the Node listener itself speaks HTTP.

### 3.2 Header and body limits

The adapter configures:
- maximum parsed header size: 16 KiB;
- maximum header count: 100;
- headers timeout: 15 seconds;
- request timeout: 30 seconds;
- keep-alive timeout: 5 seconds;
- default body maximum: 64 KiB;
- configurable body maximum range: 1 KiB to 1 MiB.

It rejects malformed methods/request targets and oversized declared or streamed bodies. Steam and account-link handlers apply a stricter 16 KiB JSON body limit; Steam platform proof has a separate 12 KiB maximum.

These are positive source-level controls. They do not replace ingress limits, connection-rate controls, concurrency caps, proxy buffering policy or capacity testing. The HTTP listener also has no application-level per-route deadline around arbitrary dependency promises visible in this adapter; downstream DB/provider clients must have their own bounded timeouts.

### 3.3 Request lifecycle and edge cases requiring tests

Before production, add or verify tests for:
- duplicate/conflicting Content-Length and Transfer-Encoding behavior at the actual reverse proxy and Node versions used;
- malformed/duplicate critical headers and multiple Cookie/Authorization values;
- client disconnect during streamed body reads and during a slow dependency call;
- slow body upload and slow response dependency behavior;
- oversized chunked bodies without Content-Length;
- connection exhaustion and concurrent keep-alive clients;
- unexpected Expect: 100-continue behavior;
- HTTP parser and proxy normalization agreement for encoded slashes, dot segments, duplicate slashes, query strings and unusual percent-encoding;
- graceful shutdown while requests are active.

Do not assume a unit test using Node's local HTTP listener proves the production proxy chain handles the same bytes and headers.

## 4. TLS termination, proxy trust and client identity

### Existing controls

The process defaults to binding to loopback. The deployment architecture says a TLS-terminating reverse proxy should be the only public entry point. The trusted client-key resolver:
- uses the TCP peer address when it is not a configured trusted proxy;
- reads X-Forwarded-For only if the immediate peer is trusted;
- normalizes and validates every IP address;
- caps the chain at 16 entries;
- walks right-to-left, skipping trusted proxy hops and selecting the first untrusted client address;
- fails closed for missing, malformed, overlong or all-trusted chains.

The Node adapter overwrites the internal `x-psz-runtime-client-key` header; it does not accept a client-provided value as authoritative. Rate limiters consume that internally derived value.

### Deployment requirements

- Public network traffic must terminate at the approved TLS proxy/load balancer.
- The application listener must be private and reachable only from the intended proxy addresses/network.
- The proxy must remove untrusted client-supplied forwarding headers and append the source address it actually observed.
- `TRUSTED_PROXY_IPS` must list the actual proxy hops; do not broaden it casually or use guessed CIDR ranges.
- If proxy addresses are dynamic, choose an explicit authenticated network identity design before trusting forwarded client IPs.
- Do not expose the Node listener directly to the Internet when trusting X-Forwarded-For.

### Unverified

The repository does not prove the eventual cloud firewall/security-group rules, reverse-proxy header rewrite behavior, TLS policy, origin certificate validation, HTTP/2-to-HTTP/1 translation, or whether any other route bypasses the proxy. These require deployment tests and configuration review.

## 5. CORS, browser sessions and CSRF

### Existing controls

The application requires explicit HTTPS origins and compares the Origin header against an exact allowlist. It does not use wildcard origins. Credentialed CORS is returned only for an allowed origin. Preflight allows GET/POST and the limited headers Authorization, Content-Type and X-PSZ-CSRF.

Cookie sessions use the `__Host-` prefix, Secure, HttpOnly and a path of /. SameSite defaults to Lax and is configurable to Strict. Browser mutations require session-bound CSRF verification; the CSRF token is an HMAC-SHA-256 value tied to the server-side session binding. The account-link handler requires Origin for cookie transport and verifies CSRF. The session handler similarly distinguishes cookie and bearer transport.

CORS is not authorization and is not a CSRF substitute. The source has separate checks for both.

### Required production decisions

- Keep browser origins narrowly scoped to the actual official web client domains.
- Do not add wildcard subdomains or reflect arbitrary Origin values.
- Test cookie behavior in each supported browser and embedded webview, especially if future mobile clients use a browser-based login flow.
- Keep native bearer tokens out of browser storage; use platform secure storage in native clients when the client implementation is designed.
- Ensure logs, crash reports and analytics never collect Authorization, Cookie, session tokens, CSRF tokens or platform proofs.
- Decide whether `SameSite=Lax` is required for the intended Steam/browser callback flow; test the real login redirect/callback behavior before changing it.
- Verify session revocation, rotation and CSRF token behavior under parallel requests and concurrent devices.

## 6. Authentication, authorization and account/object boundaries

### Existing controls

Steam login accepts POST only at the exact route, rejects pre-existing Cookie or Authorization credentials, validates allowed Origin and Fetch Metadata, applies rate limiting before parsing provider proof, requires JSON, bounds the body, and accepts an object with exactly one `platformProof` property. It returns HttpOnly cookie credentials to browser-origin requests and a bearer token to requests without Origin.

Session and account-link handlers use injected authenticators. Account-link handlers explicitly state that account ID and session binding are derived from authenticated server-side session state, never request JSON. They validate exact JSON keys and configured providers. Account-link completion checks challenge ownership/binding through the service and returns a conflict when an identity is already linked elsewhere.

The internal reservation gateway authenticates service requests, checks the `reservation:issue` permission, resolves trusted player identity and match allocation server-side, and does not trust client-supplied IDs as authority.

### Authorization review still required

The inspected route set is small, but every future account-, match-, purchase-, moderation- or server-admin endpoint must define:
- actor identity and authentication method;
- function-level permission;
- object-level ownership/tenant scope;
- property-level read/write allowlist;
- state-transition preconditions;
- idempotency and replay behavior;
- audit event and privacy classification.

Do not accept a client-supplied `accountId`, `playerId`, `serverId`, `matchId`, entitlement or role as proof of authority. Resolve it from authenticated server state and check access to the specific object on every request.

The current review does not constitute a complete BOLA/BFLA audit of future endpoints because those product APIs are not yet present in the inspected route tree.

## 7. Rate limiting and resource-consumption controls

### Existing controls

PostgreSQL-backed rate limiters are composed for:
- Steam authentication;
- session extension, rotation and revocation;
- account-link challenge start and completion.

The limiter inputs include authenticated account context where available and a client key derived by the trusted HTTP adapter. The architecture requires shared atomic behavior across API instances. Handler behavior fails closed with 503 when a required rate limiter is unavailable and returns 429 when the limit is exceeded.

### Gaps and decisions

The current runtime does not show a universal route-level rate limiter for every possible future endpoint. Per-route limits must be chosen by cost and abuse potential, not copied as one global number.

Before launch, define layered quotas:
- edge: connection/request rate, concurrent connections, bandwidth and burst controls;
- IP/client: unauthenticated traffic and abuse controls using trusted proxy identity;
- account: authenticated action quotas;
- resource: per challenge, match, server, report, purchase or notification limits;
- provider: bounded Steam/EOS/external API concurrency, timeout, retry and circuit-breaker policy;
- spend: hard budget/usage guardrails for paid services.

Also add maximum concurrency and queue bounds for expensive operations. Rate limiting alone does not stop an attacker from opening many slow requests or consuming memory/DB connections before a limiter is reached.

Do not disclose exact production thresholds in public API responses or client documentation. Keep them server-side and observable.

## 8. External provider calls and SSRF

The Steam ticket verifier uses a fixed Valve API endpoint and receives the Publisher key only on the backend. This is safer than allowing arbitrary client-supplied URLs.

The audited current runtime does not expose a generic URL-fetch endpoint. That is a positive scope boundary, not proof that SSRF is impossible in all future services.

Future features that fetch URLs, images, webhooks, server status endpoints, community content or provider-supplied links must:
- use explicit host/scheme allowlists where possible;
- reject loopback, private, link-local, multicast, reserved and metadata-service destinations;
- resolve and validate DNS results and defend against DNS rebinding;
- disable or revalidate redirects;
- restrict ports and protocols;
- set strict response-size and timeout limits;
- avoid forwarding internal credentials to a redirected host;
- isolate fetch workers from database/admin networks.

Treat third-party provider responses as untrusted input. Validate schema, types, bounds, expected identity and state transitions before using them.

## 9. Error handling, headers and information disclosure

The adapter returns generic errors for internal failures and does not forward stack traces. Handler responses use JSON and no-store headers for authentication/session/account-link flows. Several handlers also set nosniff, no-referrer and same-origin resource policy.

The public directory handler has a different cache policy for public server listings. Do not apply shared caching to account/session/private responses.

Future work:
- standardize a documented error envelope and stable machine-readable codes;
- ensure invalid input errors do not echo attacker-controlled unbounded values;
- ensure provider error bodies and DB errors are not returned to clients;
- set an explicit Content-Security-Policy and other browser security headers at the web frontend/reverse proxy where applicable;
- decide whether HSTS is set at the TLS edge and test includeSubDomains/preload implications before enabling;
- add correlation/request IDs that are random or server-generated, but never use them as authorization tokens;
- never log raw secrets, session tokens, proofs, full payment payloads or unnecessary personal data.

## 10. API inventory and operational boundary

The inspected unified application router currently dispatches:
- `GET /health/live`
- `GET /health/ready`
- `GET /v1/session/csrf`
- `POST /v1/auth/steam`
- session route family under `/v1/session/`
- account-link route family under `/v1/account-links/`

The architecture documents explicitly describe the application router and Node listener as components, not a complete production deployment. Internal reservation issuance is a separate trusted gateway component and is not exposed as a public route by the audited router.

Maintain an API inventory for every deployed host and version:
- public/private classification;
- method/path and API version;
- owning service and data owner;
- authentication and authorization policy;
- request/response schema and size;
- rate limit and cost class;
- dependencies and timeouts;
- data classification and retention;
- deprecation date and monitoring owner.

Do not publish internal control-plane routes on the same public listener by convenience. Prefer private network exposure and separate workload identity for internal services.

## 11. OWASP API Security Top 10 mapping

This mapping is a review checklist, not a claim that each risk is present or absent.

| OWASP API risk | PSZ relevance | Evidence / next action |
|---|---|---|
| API1 Broken Object Level Authorization | High for account, match, purchase, report and server-owner APIs | Current account linking derives account from session; future object routes require ownership tests for every identifier. |
| API2 Broken Authentication | High | Steam proof, opaque sessions, bearer/cookie distinction exist; test provider callback, token theft, replay and lifecycle end-to-end. |
| API3 Broken Object Property Level Authorization | High as API surface grows | Current handlers use exact input keys in key flows; maintain explicit request DTO allowlists and response field allowlists. |
| API4 Unrestricted Resource Consumption | High | Body/timeouts and selected shared rate limits exist; add edge quotas, concurrency caps, provider budgets and route-specific policies. |
| API5 Broken Function Level Authorization | High for future admin/operator functions | Keep administrative routes separate and require explicit role/permission checks at service boundary. |
| API6 Unrestricted Sensitive Business Flows | High for account linking, purchases, rewards, reports and match allocation | Add idempotency, quotas, fraud controls and server-side state checks. |
| API7 SSRF | Medium/future | No generic URL-fetch route seen in audited router; apply strict egress policy and URL validation to future fetch features. |
| API8 Security Misconfiguration | High at deployment boundary | Source defaults are defensive, but TLS/proxy/network configuration is not proven by repository code. |
| API9 Improper Inventory Management | High as routes and services expand | Keep host/route/version inventory and remove debug/obsolete endpoints before launch. |
| API10 Unsafe Consumption of APIs | High for Steam/EOS and future providers | Validate provider response schemas, identity binding, timeouts, retry limits and failure behavior. |

## 12. Required security test plan

### HTTP parser and edge
- malformed request target, Host mismatch, encoded path variants and duplicate headers;
- Content-Length and Transfer-Encoding ambiguity at proxy and Node edge;
- chunked body over limit, slow upload, early disconnect and request timeout;
- connection flood, keep-alive exhaustion and concurrent request saturation;
- TLS termination and proxy header rewrite test in a production-like network.

### Authentication/session
- invalid, expired, replayed and wrong-app Steam proofs;
- proof from wrong Steam identity/account binding;
- duplicate Cookie/Authorization headers and mixed cookie/bearer transport;
- stolen/revoked/rotated session token behavior;
- CSRF missing, invalid, cross-origin and cross-site cases;
- session fixation, concurrent refresh/rotation and logout race;
- provider outage, slow response and retry storm.

### Authorization
- account A cannot read/change account B objects;
- user cannot invoke admin or internal-only functions;
- user cannot set protected properties, roles, entitlement or ownership fields;
- linked identity conflict cannot silently merge accounts;
- stale or revoked sessions cannot perform state-changing operations.

### Abuse and resource limits
- distributed IP and account abuse across multiple API instances;
- rate limiter unavailable and database saturation fail-closed behavior;
- high-cardinality identifiers and storage growth;
- expensive endpoint concurrency and queue saturation;
- external provider throttling and retry amplification.

### External dependencies and deployment
- provider schema drift and malformed responses;
- DNS rebinding/redirect/private-address tests for any future URL fetcher;
- secret and token redaction in logs/traces/crash reports;
- public listener cannot be reached around the TLS proxy;
- only intended proxy IPs can influence trusted client identity.

No such dynamic security test suite or penetration test was executed as part of this research document.

## 13. Prioritized implementation plan

1. **Deployment boundary proof:** write and execute a production-like test that proves TLS edge, network isolation, proxy header rewriting and trusted-client identity work together.
2. **Route security inventory:** make a machine-readable route registry or OpenAPI contract with auth, authorization, size, timeout, rate and data-classification metadata.
3. **Resource budgets:** add bounded concurrency, dependency timeouts, provider circuit breakers and edge-level quotas; load-test with multiple API instances.
4. **Authorization test harness:** add reusable account/object/function/property authorization tests before introducing progression, purchases, moderation and admin routes.
5. **Security headers and error contract:** standardize response headers, error envelope and safe logging at the public edge.
6. **Abuse-flow controls:** add idempotency and fraud/abuse protections to sensitive business flows as those APIs are implemented.
7. **Provider resilience:** validate third-party responses and test timeouts, throttling, retries and schema changes.
8. **External assessment:** commission independent penetration testing after the public deployment architecture and real endpoints exist; remediate findings before launch.
9. **Continuous verification:** add dependency and secret scanning, API contract checks, fuzzing/property tests and scheduled security regression tests.

No implementation item above is claimed as completed by this research.

## 14. Sources

1. OWASP API Security Top 10 (2023): https://owasp.org/www-project-api-security/
2. OWASP API Security Top 10 — risk descriptions: https://api-security.owasp.org/editions/2023/en/0x11-t10/
3. OWASP REST Security Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html
4. Node.js HTTP API documentation: https://nodejs.org/api/http.html

The OWASP API Top 10 is used as a risk taxonomy and checklist, not as a certification or exhaustive security standard. Node.js timeout/header documentation is used to interpret the listener's configured controls; deployment behavior still depends on the actual Node runtime and proxy.

---

**Verification label:** source-inspected / research-only. No runtime code, migration, reverse-proxy configuration, WAF, firewall rule, production rate limit, external scan, fuzz campaign, load test, penetration test or live deployment was created or executed by this document.
