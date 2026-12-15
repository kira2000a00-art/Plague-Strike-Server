# Research 033 — Admission Runtime Composition, Player Grant Issuance and Server Redemption API

**Project:** Plague-Strike Zombie (PSZ)  
**Status:** source-backed runtime composition audit and implementation contract; documentation only  
**Branch / PR:** `research/steamworks-backend-scope-audit`, PR #5  
**Engine baseline:** Unreal Engine 5.8; unchanged  
**Server model:** PSZ-authoritative matchmaking and official Dedicated Servers only  
**Platforms:** Windows PC, Android and iOS  
**Related research:** 016, 026, 028, 029, 031, 032  
**Audit date:** 15 December 2026

## 1. Executive summary

Research 033 defines how the existing admission primitives could be composed into the PostgreSQL API runtime without conflating player authentication, platform identity, trusted backend service authentication and Dedicated Server workload identity.

The current repository has useful independent components:

- opaque PSZ sessions with PostgreSQL persistence and cookie/bearer authentication;
- CSRF protection for cookie-authenticated browser requests;
- a Steam Web API ticket verifier for PSZ backend login;
- provider-account linking for Steam (and an EOS adapter contract, not a wired runtime);
- ES256/JWS admission grant signing and verification;
- PostgreSQL reservation creation and one-time grant consumption;
- HMAC service-to-service request authentication with key IDs, permissions, timestamp bounds and shared nonce replay protection;
- a PostgreSQL match-allocation lookup adapter;
- a Dedicated Server registry and heartbeat credential primitive.

However, the components are not composed into a live admission runtime. The existing router has no player admission-grant endpoint and no server redemption endpoint. The API startup does not configure admission signing keys, service-principal keys, allocation admission policy or a server workload identity verifier.

### Main architecture decision

Use two separate API trust paths:

1. **Player grant issuance:** authenticate the player with the existing PSZ session authenticator; derive the canonical PSZ account from that session; load the provider identity and current allocation from trusted backend stores; issue a short-lived grant. Never accept account, match, server, allocation or provider-subject identifiers as authority from the client.
2. **Server grant redemption:** authenticate the exact enrolled Dedicated Server process with a dedicated workload credential; derive its server-instance and process-generation context from that authenticated credential; validate and atomically consume the grant against current allocation/reservation state. Do not accept a player cookie, player bearer session, Steam Publisher API key or heartbeat token as server authentication.

The internal HMAC reservation gateway remains a separate service-to-service primitive. It is not a substitute for the player-facing endpoint and is not currently mounted as an HTTP route.

This document does not implement routes, migrations, runtime code, credentials or server binaries. No production admission path is established by this research.

## 2. Actual source baseline

The audit fetched the current files from the PR branch rather than relying on previous document snapshots.

| Source | Verified responsibility |
|---|---|
| `src/postgres-api-runtime.ts` | Composes Steam login, PSZ sessions, account linking, rate limiters, CSRF, router and Node listener |
| `src/api-http-application.ts` | Routes health, Steam login, session management and account links |
| `src/session-service.ts` | Opaque session issuance, authentication, rotation and revocation |
| `src/session-http-handler.ts` | Cookie/bearer session management, origin/CSRF checks and rate limits |
| `src/postgres-session-store.ts` | PostgreSQL-backed session and token state |
| `src/account-identity-link-http-handler.ts` | Authenticated provider-link workflow with CSRF for cookie sessions |
| `src/postgres-player-account-identity-store.ts` | Resolves a provider subject to a canonical PSZ account |
| `src/trusted-reservation-command.ts` | Resolves a Steam/EOS platform proof to a linked account and active allocation |
| `src/reservation-issue-gateway.ts` | HMAC-authenticated internal reservation issuance gateway |
| `src/service-request-auth.ts` | HMAC request signing/verification, permission check, timestamp and nonce replay protection |
| `src/postgres-service-request-nonce-store.ts` | Shared PostgreSQL nonce claim |
| `src/postgres-match-allocation-store.ts` | Reads and writes the current account allocation |
| `src/admission.ts` | Admission grant claim validation and admission orchestration |
| `src/jose-admission.ts` | ES256 JWS issuer/verifier |
| `src/reservation-issuer.ts` | Creates grant claims and persists reservation |
| `src/postgres-admission-store.ts` | Reservation persistence and transactional one-time consumption |
| `src/dedicated-server-registry.ts` | Server instance provisioning and heartbeat operations |
| `src/node-api-server.ts` | HTTP body limits, trusted client-key injection and Fetch API adapter |
| `src/server-config.ts` | Current API environment configuration |

### 2.1 Existing runtime composition

`createPostgresApiRuntime` currently composes:

- `PostgresSessionStore` and `createSessionService`;
- `createSessionAuthenticator`;
- `SteamTicketVerifier` and Steam login service;
- Steam login, session and account-link rate limiters;
- `PostgresAccountIdentityLinkStore`;
- account-linking service with only the Steam verifier wired;
- session-bound CSRF protection;
- session and account-link HTTP handlers;
- `createApiHttpApplication`;
- `createNodeApiServer`.

Its returned stores contain the session store; its services contain sessions, Steam auth and account linking. Admission, reservation issuance, match allocation and server registry are not composed into this runtime.

### 2.2 Existing public router

`createApiHttpApplication` currently routes:

- `GET /health/live`;
- `GET /health/ready`;
- `GET /v1/session/csrf`;
- `POST /v1/auth/steam`;
- `/v1/session/*`;
- `/v1/account-links/*`.

It has no admission route. CORS currently allows only the existing application headers: `authorization`, `content-type` and `x-psz-csrf`. The Node adapter has a bounded request body and overwrites the internal `x-psz-runtime-client-key` header after resolving a trusted client key. That client-key header is for client/IP rate limiting; it is not server workload authentication.

### 2.3 Existing runtime configuration

`parseServerEnvironment` currently requires the database, TLS/origin configuration, Steam Publisher API key/AppID, session binding pepper, CSRF secret and three rate-limit peppers. It does not configure:

- admission issuer and audience;
- ES256 admission private/public key material or key-ring policy;
- admission grant lifetime and protocol version;
- server workload key registry/verifier;
- per-process server principal binding;
- internal admission redemption permission/key scope;
- admission issuance rate-limit policy.

Adding these values requires explicit configuration validation and secret-custody design. Do not place private keys or long-lived server credentials in source control, client builds, public environment diagnostics or logs.

## 3. Important documentation/source discrepancy

`docs/architecture/007-authenticated-reservation-issue-gateway.md` states that the trusted reservation resolver validates an opaque player session credential.

The current source implementation does something different:

- `src/trusted-reservation-command.ts` parses a provider and raw platform proof;
- it calls the configured provider verifier;
- it resolves the verified provider subject to a PSZ account through `PlayerAccountIdentityStore.findAccount`;
- it loads the active allocation for that account;
- it returns the trusted identity and allocation.

It does **not** authenticate an opaque PSZ session in that resolver. The HMAC gateway authenticates the calling backend service, not the player session. The raw body is passed to the resolver after service authentication.

This is not a cosmetic documentation issue. It changes which credential is being verified, who the authenticated principal is, and where player authorization occurs.

**Required reconciliation before implementation:**

1. Update architecture document 007 to describe the source behavior accurately, or deliberately change the implementation in a separately reviewed code task.
2. Do not call the current resolver a PSZ-session resolver.
3. Do not mount the existing internal gateway as a public player endpoint.
4. Do not let an internal service principal's permission imply that the player named in the request is authenticated.
5. Preserve separate tests for service authentication and player/provider identity authentication.

## 4. Trust domains and endpoint separation

| Trust domain | Credential | Authenticated subject | Intended API surface |
|---|---|---|---|
| Player application | PSZ opaque session cookie or bearer token | Canonical PSZ account | Public player API |
| External platform | Fresh provider proof, where a flow explicitly requires it | Verified provider subject | Provider verifier only |
| Matchmaking service | Service HMAC key / approved workload identity | Matchmaking service principal | Private internal API |
| Dedicated Server process | Dedicated per-process workload credential | Exact PSZ server instance + process generation | Private server-control API |
| Admission grant | PSZ ES256 one-use token | One player reservation in one match/server | Delivered to player; redeemed only by the intended server |
| Heartbeat | Dedicated heartbeat credential | Registered server instance for heartbeat reporting | Private control-plane heartbeat API |

These credentials are not interchangeable:

- PSZ player sessions must never authenticate a server.
- Server workload credentials must never be returned to a player.
- Heartbeat credentials must not authorize player redemption.
- A Steam Web API ticket used for backend login is not a PSZ admission grant.
- A Steam Game Server session ticket is not a server workload credential.
- A PSZ admission grant is not an application session.
- The internal HMAC service credential does not prove a player's identity.

## 5. Player-facing grant issuance contract

### 5.1 Proposed route

Proposed logical route:

`POST /v1/matches/current/admission-grants`

This path is a proposal, not a committed route. A versioned alternative is acceptable if the route naming convention is standardized before implementation.

The route is a **player API**. It must authenticate the request through the same server-side PSZ session authenticator used by session and account-link handlers.

### 5.2 Authentication rules

1. Accept exactly one credential transport: PSZ cookie or PSZ bearer session.
2. Reject simultaneous cookie and Authorization credentials, malformed tokens and unsupported schemes.
3. For cookie sessions, require an allowlisted Origin and valid session-bound CSRF token. Apply the existing cross-site protections.
4. For bearer sessions, do not require browser CSRF, but still enforce HTTPS, bounded body, authentication and rate limits.
5. Resolve `accountId` only from the authenticated session object. Never read it from JSON, query parameters or URL path.
6. If session authentication or its backing store is unavailable, fail closed.
7. The endpoint must not accept arbitrary SteamID, EOS PUID, Apple subject, Google subject, match ID, server ID, allocation ID, reservation ID or IP/port as authority.

The existing `createSessionAuthenticator` already chooses cookie or bearer transport and rejects mixed credential use. The existing account-link HTTP handler is the closest route pattern for authenticated session, CSRF and bounded JSON handling.

### 5.3 Provider identity resolution

The player-facing issuance endpoint should not ask the client to assert its provider subject. It should load a provider identity already linked to the authenticated canonical PSZ account.

The current `PostgresPlayerAccountIdentityStore.findAccount(provider, providerSubject)` resolves in the opposite direction (provider subject to account). A player issuance adapter needs a trusted lookup in the account-to-provider direction, for example:

- list the account's verified linked identities;
- select an identity according to platform/build policy;
- reject if there is no eligible linked identity or there is an ambiguous/conflicting mapping;
- bind the selected provider and subject into the grant;
- record the provider choice and non-secret audit correlation.

The exact API shape must avoid returning all linked provider identifiers to the client unnecessarily.

For Steam PC, the linked Steam identity is used in the grant, and the UE server separately performs the Steam Game Server auth check described in Research 032. For Android/iOS, only a provider with a real server-verifiable adapter and account-link path may be enabled. The current runtime only wires Steam. EOS, Apple and Google support must not be inferred from the admission provider union type.

### 5.4 Allocation and match policy

The route must load current allocation from trusted backend state using the canonical account ID. The client cannot choose the match or server.

The current `PostgresMatchAllocationStore.findActiveAllocation` query selects the most recent row for an account where status is `allocated` and expiry is after the PostgreSQL clock. This is a useful lookup primitive, but it does not by itself verify:

- the authoritative match roster is frozen and still includes the account;
- the match is not completed, cancelled or under sanction lock;
- the allocation's server instance is still registered and healthy;
- the server has current readiness and capacity;
- the provider resource still maps to that server instance;
- the current process generation/fencing token;
- game build, map/mode and protocol compatibility;
- an admission cutoff or drain state.

Research 031's allocation orchestrator and Research 029's server registry must be composed through trusted adapters. A row with `status='allocated'` alone is not sufficient proof that the server can safely accept players.

### 5.5 Issuance operation

Recommended service composition:

1. authenticate PSZ player session;
2. derive canonical account ID;
3. resolve eligible linked provider identity from backend store;
4. load current match roster slot and active allocation;
5. verify match, server, process, capacity and protocol policy;
6. apply atomic shared rate limit and per-account issuance policy;
7. create reservation and ES256 grant with a stable issuance idempotency contract;
8. persist reservation before returning token;
9. return only the endpoint and grant data needed for connection;
10. emit a redacted audit event.

The current `createReservationIssuer` signs the grant before persisting its reservation and returns the token only after persistence succeeds. Its store returns `allocation_request_conflict` if an allocation request ID has already been used. It does not securely recover and return the original token on retry. The public endpoint must not blindly retry issuance and create duplicate active reservations or strand the player with a token that was never delivered.

Before implementing player retries, choose one of:

- persist an idempotency record bound to account, allocation and request hash, with a safe encrypted/recoverable response policy;
- make the initial request one-shot and require a deliberate new reservation after expiry/cancellation;
- use a separate issuance-attempt state machine with bounded retry and reconciliation.

Never store raw grant tokens in plaintext merely to make retries convenient. If a recoverable response is required, design encrypted-at-rest token response handling, expiry and key rotation explicitly. Otherwise return a conflict and let a controlled new issuance path create a new grant after the prior reservation is safely invalidated.

### 5.6 Suggested request and response

The request should contain no authority-bearing identifiers. It may be an empty JSON object or a bounded idempotency key header after the idempotency design is settled.

Illustrative success response (field names are not yet committed):

- `status`: `issued`;
- `grant`: signed PSZ admission token;
- `expiresAt`: UTC timestamp or Unix seconds, with one canonical format;
- `serverEndpoint`: address/port obtained from the verified allocation mapping;
- `protocolVersion`: server protocol version.

Do not return signing key IDs, server workload secrets, raw provider tickets, database identifiers not required by the client, or internal provider resource credentials.

Use `Cache-Control: no-store`, `Pragma: no-cache`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, strict JSON content type, bounded response fields and non-sensitive error codes.

The endpoint must not place a grant in a URL, query string, redirect target, analytics event or referrer-bearing link.

## 6. Dedicated Server redemption contract

### 6.1 Proposed route

Proposed private logical route:

`POST /internal/v1/server-admissions/redeem`

This route must be reachable only through a controlled server-to-server network path or authenticated service ingress. CORS is not a security boundary for it. It must not be exposed as an ordinary player route.

A separate host or listener is preferable if deployment permits it. If a shared listener is retained, route authorization and network policy must still distinguish player and server trust domains.

### 6.2 Server workload authentication

The redemption request must authenticate the exact enrolled server process.

The authenticated principal must map server-side to:

- PSZ server-instance ID;
- provider resource identity;
- current allocation ID;
- process generation/fencing token;
- allowed build and protocol;
- allowed server operations;
- credential status, expiry and revocation state.

The route must derive this context from the credential registry or provider workload identity. It must not accept a client-supplied `serverInstanceId` or `processGeneration` as the source of truth.

The current `service-request-auth.ts` is a useful primitive: HMAC-SHA256 over a canonical method, exact request target, timestamp, nonce and body digest; key ID; permission check; timing-safe signature comparison; and shared atomic nonce claim. It authenticates a configured service principal. It does not currently bind a configured key to a particular PSZ server instance/process generation, and it is not wired to a server route.

**Do not reuse the existing heartbeat token for redemption.** Research 029 established that the heartbeat token is a separate bearer credential. A credential with only heartbeat scope must not gain admission-redeem scope.

Before implementation, select and document one workload-authentication model compatible with the selected hosting provider:

- provider-issued workload identity / mutual TLS where supported and verifiable by PSZ;
- or a PSZ-issued, per-process, narrowly scoped secret with key ID, bounded lifetime, rotation and revocation, using a reviewed message-authentication scheme.

The existing generic HMAC adapter may be extended for per-process principals only after key lookup, credential lifecycle, process fencing and secret delivery are designed. Do not use one static shared HMAC key for every server in the fleet.

### 6.3 Redemption request

The server sends:

- signed PSZ grant;
- server-observed provider identity verification result or trusted provider callback reference;
- pending connection-attempt/challenge reference;
- protocol/build information observed by the server.

The request must not allow the caller to select a different account, match, server, allocation or reservation. Those values are extracted from the signed grant and compared with the authenticated server context and authoritative database state.

Do not send a raw Steam ticket to the redemption route unless a separately reviewed protocol requires it. Steam server validation should be completed through the appropriate Steam Game Server auth interface, and the resulting verified SteamID should be bound to the pending connection. The PSZ backend should receive the verified identity result/reference needed for account/grant comparison, not a second unrelated credential channel.

### 6.4 Redemption checks

Before one-time consumption, backend must verify:

1. workload credential is valid, current and not revoked;
2. authenticated principal maps to the current server instance and process generation;
3. server instance is not offline, terminated, draining or unhealthy;
4. server is enrolled and bound to the current allocation;
5. allocation remains active and maps to this server instance;
6. match remains active and roster slot is eligible;
7. grant signature, pinned algorithm, protected type, issuer and exact audience are valid;
8. grant expiry and reservation expiry are valid using authoritative time;
9. account, provider identity, match, server, reservation and protocol/build match;
10. current sanctions and admission policy allow the player;
11. connection-attempt binding is valid and unused;
12. reservation and grant ID are consumed atomically in the shared store.

The current `createAdmissionService.admit(token, context)` verifies the grant and compares identity, match and server context, then calls `AdmissionStore.consumeGrant`. The current PostgreSQL store atomically transitions the reservation and inserts the unique `jti` record. Neither module receives a trusted workload principal or process generation today. A route adapter must not fabricate those values from request JSON.

Research 032's connection-attempt binding remains an unresolved production requirement. Do not ship a route that treats `jti` uniqueness as a complete defense against a stolen token being raced on two sockets.

### 6.5 Redemption response

Success should return a minimal one-use decision bound to the pending connection attempt:

- `status: admitted`;
- opaque admission decision/correlation ID;
- account and reservation identifiers only if the UE server requires them for its authoritative match state;
- expiry/deadline for completing the pending handshake.

Failure should return a stable non-sensitive reason class. It must not disclose whether an arbitrary account exists, expose allocation internals or return cryptographic/database errors.

A backend timeout after transaction commit is an ambiguous outcome. The server must not blindly retry and create a second player. Design an idempotent redemption-attempt record or a safe reconciliation query bound to the same authenticated server process and connection attempt. A retry with the same attempt may recover the same decision; a different attempt must not reuse the grant.

## 7. Internal reservation gateway disposition

The current `createReservationIssueGateway` should remain an internal service primitive unless a deliberate architecture change is approved.

Current behavior:

- authenticates HMAC service request with `reservation:issue`;
- validates timestamp and one-use nonce;
- invokes the trusted resolver only after service authentication;
- resolver verifies Steam/EOS platform proof and maps provider subject to PSZ account;
- resolver loads current allocation;
- issuer creates and persists reservation and signed grant.

Current limitations:

- no HTTP route is mounted;
- no runtime composition is present;
- the resolver does not authenticate a PSZ opaque session despite architecture document 007 wording;
- the allocation lookup is not a full server readiness / roster / process fencing check;
- the current resolver provider type supports Steam/EOS only;
- no service-key deployment, rotation or live matchmaker caller is established.

**Recommended disposition:** keep this gateway isolated for a trusted backend caller, correct document 007, and build the player-facing session route as a separate adapter. Do not expose the HMAC endpoint to game clients. If the matchmaker later needs to initiate player grant issuance, define a distinct trusted command that references a canonical PSZ account and roster slot already stored by PSZ; do not let it smuggle a player identity through arbitrary request JSON.

## 8. Rate limits, abuse controls and request parsing

Create separate rate-limit policies for:

- player grant issuance per canonical account;
- player grant issuance per trusted client key / network source;
- server redemption per authenticated server process;
- invalid grant/signature attempts;
- pending connection attempts;
- internal service issuance per principal.

Do not reuse a session lifecycle limiter whose action enum only covers extend/rotate/revoke. Do not use a global in-memory counter in a multi-instance deployment.

Required route protections:

- HTTPS only;
- strict method and content type;
- bounded body and header sizes;
- exact JSON keys and field validation;
- no duplicate/ambiguous credential transports;
- CSRF for cookie sessions;
- trusted proxy/client-key derivation as implemented by the Node adapter;
- shared database-backed rate limits;
- bounded pending attempts and provider callback deadlines;
- generic external errors and detailed redacted internal audit codes;
- `Cache-Control: no-store` and no raw secret/token logging;
- explicit timeout and cancellation behavior.

The server route should not use browser CORS to authenticate a Dedicated Server. Network isolation plus cryptographic workload authentication are required.

## 9. Persistence and transaction boundaries

The existing migrations include:

- `001_admission_store.sql`: reservation and consumed-grant tables;
- `002_reservation_allocation_request.sql`: allocation-request uniqueness for reservation creation;
- `003_service_request_nonces.sql`: service request replay protection;
- `004_match_allocations.sql`: account allocation rows;
- `014_dedicated_server_registry.sql`: server instance registry and heartbeat digest.

Research 033 does not add a migration. A later implementation may require additional durable state for:

- issuance idempotency and safe retry recovery;
- connection-attempt challenge and one-time redemption result;
- server workload credentials, key IDs, generation/fencing and revocation;
- allocation-to-server process generation binding;
- admission audit correlation and bounded cleanup.

Do not add these tables before defining state transitions, uniqueness constraints, retention windows and transaction boundaries.

### 9.1 Required atomicity

At minimum, successful redemption must be one transaction over authoritative state that guarantees:

- reservation belongs to the grant's account/match/server/allocation;
- reservation is active and unexpired;
- grant ID has never been consumed;
- connection attempt/challenge belongs to the exact pending server connection;
- process generation and allocation are still current;
- one redemption succeeds at most once.

If current server/allocation state is stored in a different database or service, define a consistent authority and an explicit signed/fenced decision protocol. Do not claim atomicity across separate stores without an actual transaction or equivalent protocol.

### 9.2 Server process fencing

A server instance can restart. The same provider resource or PSZ server-instance ID may survive a process replacement. Therefore:

- process generation must change on each new process enrollment;
- workload credentials must bind that generation;
- old generation credentials must be rejected;
- old pending challenges and grants must be invalidated or reconciled;
- stale heartbeat sequence numbers must not allow a replaced process to impersonate the new process;
- allocation binding must be revalidated after restart.

Research 029 documents that the current registry does not yet implement a complete credential rotation/revocation and fencing lifecycle. Research 031 defines fencing at the orchestration design level but does not establish it as implemented runtime behavior.

## 10. Runtime composition plan

A future implementation should add explicit dependency contracts rather than instantiate secret-sensitive services implicitly inside route handlers.

### 10.1 Player path composition

Conceptual dependency graph:

1. `PostgresSessionStore` + existing session service/authenticator;
2. new read-only linked-identity-by-account adapter;
3. trusted match/roster/allocation/server readiness adapter;
4. `PostgresAdmissionStore` for reservation persistence;
5. `createJoseAdmissionGrantIssuer` using a configured signer key;
6. `createReservationIssuer`;
7. admission issuance policy and dedicated shared rate limiter;
8. player admission HTTP handler;
9. router registration and route tests;
10. runtime config validation and secret injection.

The new player handler must receive the already authenticated session object; it must not parse the cookie or bearer token itself. It must derive account ID from the session and invoke a service that loads identity and allocation from trusted stores.

### 10.2 Server path composition

Conceptual dependency graph:

1. dedicated workload credential verifier / provider workload identity adapter;
2. key-to-principal-to-server-instance/process-generation mapping;
3. server registry and active allocation lookup;
4. configured ES256 admission grant verifier;
5. admission policy;
6. connection-attempt binding store;
7. `PostgresAdmissionStore` or a transactionally extended redemption store;
8. private server redemption HTTP handler;
9. private route/listener and network policy;
10. server credential lifecycle, monitoring and audit.

The server route must not share player session middleware. It must use a distinct authentication contract and distinct rate-limit scope.

### 10.3 Runtime return shape

If the runtime later exposes internal services for tests or trusted composition, return only non-secret service interfaces and store handles. Never return private signing keys, HMAC secrets, server credentials or raw session tokens through diagnostics or health endpoints.

## 11. Error model and failure policy

| Condition | Player endpoint | Server redemption endpoint |
|---|---|---|
| No/invalid PSZ session | 401 | Not applicable |
| Cookie CSRF/origin failure | 403 | Not applicable |
| No linked eligible provider identity | Generic conflict/authorization result | Identity mismatch / reject |
| No active allocation | Generic conflict | Reject |
| Allocation/server not ready | Retryable unavailable/conflict without endpoint leak | Reject |
| Invalid/expired grant | Not normally accepted as request input | Reject |
| Wrong server/process generation | Not disclosed to player | Reject and security event |
| Replay/consumed grant | Issue a new grant only through controlled policy | Reject; never re-admit |
| Admission store unavailable | 503; no grant returned | Fail closed |
| Signing key unavailable | 503; no unsigned fallback | Not applicable |
| Workload credential revoked | Not applicable | Reject; stop new admissions |
| Database timeout | 503; no success claimed | Fail closed; reconcile ambiguous commit |
| Rate limit exceeded | 429 | 429 or connection-level throttle |
| Provider identity verifier unavailable | Do not infer identity | Keep pending only within bounded deadline, then reject |

Do not return internal exception messages to clients. Use stable machine-readable codes and a correlation ID. Raw grants, platform tickets, PSZ session tokens, HMAC signatures and private keys must never appear in logs.

## 12. Test plan

### 12.1 Player endpoint

- valid cookie session + valid CSRF + exact allowlisted Origin;
- valid bearer session with no cookie;
- cookie and bearer presented together;
- invalid, expired, revoked or rotated session token;
- cross-site request, missing Origin and invalid CSRF;
- account ID supplied in JSON/query/path is ignored or rejected;
- Steam subject supplied by client is ignored or rejected;
- unlinked provider, conflicting provider link and multiple eligible identities;
- no allocation, expired allocation, cancelled/completed match;
- server not ready, unhealthy, draining or wrong build/protocol;
- duplicate idempotency key with same request body;
- duplicate key with changed request body;
- response lost after reservation persistence;
- signer unavailable and PostgreSQL unavailable;
- per-account and per-client rate limits across multiple API instances;
- response headers prevent caching and token leakage.

### 12.2 Server endpoint

- no workload credential;
- invalid signature, timestamp, nonce or key ID;
- key lacks `admission:redeem` permission;
- credential maps to another server instance;
- stale process generation/fencing token;
- heartbeat token presented as workload credential;
- player PSZ session presented as server credential;
- old/revoked server credential;
- invalid grant, wrong audience/type/issuer, expiry or protocol;
- wrong match/allocation/server/reservation;
- provider identity mismatch;
- duplicate `jti`;
- duplicate connection-attempt challenge;
- same token raced on two sockets;
- two simultaneous redemptions through different API processes;
- database commit succeeds but HTTP response is lost;
- process restart during redemption;
- server drains or goes offline between grant issue and redemption;
- store unavailable fails closed;
- no gameplay admission decision on timeout or late callback.

### 12.3 Integration and regression

- existing Steam login, session lifecycle, account linking and CSRF tests remain green;
- existing internal HMAC gateway tests remain green;
- service nonce replay protection remains cross-process;
- route-level body limits and trusted proxy key injection remain enforced;
- migration order and disposable PostgreSQL 16 integration tests;
- key rotation overlap, revocation and incident response;
- logs and metrics contain no raw credentials;
- end-to-end packaged UE 5.8 client/server tests on Windows, Android and iOS after the actual server transport is selected.

CI success on TypeScript/PostgreSQL tests is not proof of a deployed service, configured secrets, provider integration, or UE 5.8 compatibility.

## 13. Implementation order and release gates

1. Correct architecture document 007 to match the actual platform-proof resolver, or separately revise the resolver by an explicit code task.
2. Decide the player issuance identity policy: linked identity lookup, supported provider selection, and account-to-provider mapping.
3. Define the authoritative allocation/readiness adapter that joins roster, allocation, server registry, process generation and protocol compatibility.
4. Define issuance idempotency, retry and reservation cancellation behavior.
5. Define the player issuance handler, its session/CSRF contract, shared rate limit and response schema.
6. Define server workload identity and per-process credential lifecycle. Do not reuse heartbeat credentials.
7. Define private server redemption route, authenticated process context and permission scope.
8. Define connection-attempt challenge binding and idempotent recovery after ambiguous commit.
9. Define transaction boundaries and any required migration before writing runtime code.
10. Compose services into `createPostgresApiRuntime` and/or a distinct private server-control runtime.
11. Add unit, route, PostgreSQL concurrency, replay, failure-injection and regression tests.
12. Verify CI on the exact new head commit.
13. Only after backend tests pass, implement the UE 5.8 server-side adapter and pre-PlayerState admission gate.
14. Run cross-platform packaged end-to-end tests and provider validation before production enablement.

No step should be marked implemented because a design document or interface exists.

## 14. Implementation status matrix

| Capability | Current evidence | Status |
|---|---|---|
| Player PSZ session auth | `session-service.ts`, `session-http-handler.ts` | Implemented backend primitives |
| Cookie CSRF protection | CSRF service and session/account-link handlers | Implemented backend primitives |
| Steam backend login verifier | `SteamTicketVerifier` wired in runtime | Composed for PSZ login |
| Steam account link | Account-link route and Steam verifier | Composed |
| EOS/Apple/Google player identity | Provider type/partial adapter contracts | Not wired in current runtime |
| Linked provider lookup by account | Existing store resolves provider subject to account | Reverse lookup required for proposed player route |
| Active allocation lookup | `PostgresMatchAllocationStore` | Implemented basic lookup; insufficient readiness/roster checks |
| ES256 admission signer/verifier | `jose-admission.ts` | Implemented library adapter |
| Reservation issuer | `reservation-issuer.ts` | Implemented library primitive |
| Atomic reservation/grant consumption | `postgres-admission-store.ts` | Implemented source primitive; production deployment not established |
| Internal HMAC reservation gateway | `reservation-issue-gateway.ts` | Implemented library; no HTTP route/runtime composition |
| Resolver behavior described by architecture 007 | Current source verifies Steam/EOS platform proof | Documentation mismatch; correction required |
| Public player grant endpoint | Router/runtime audit | Not implemented |
| Player admission rate limiter | Current limiters cover other actions | Not implemented |
| Server workload credential registry | Registry currently has heartbeat token only | Not implemented |
| Server process generation/fencing | Research 029/031 | Proposed; not implemented |
| Private server redemption endpoint | Router/runtime audit | Not implemented |
| Connection-attempt binding | Research 032 | Design decision unresolved; not implemented |
| Runtime signing-key configuration | `server-config.ts` | Not implemented |
| UE 5.8 grant validation / pre-PlayerState gate | Backend repository | Not present or tested |
| Production live admission flow | No deployment/e2e evidence | Not established |

## 15. Standards and security references

1. IETF RFC 8725 — JSON Web Token Best Current Practices: https://www.rfc-editor.org/rfc/rfc8725.html  
   Requires algorithm verification and recommends explicit typing, audience validation, issuer/subject validation and mutually exclusive validation rules for different JWT uses. This supports the existing separate PSZ admission-token profile; it does not itself define PSZ authorization policy.
2. IETF RFC 9421 — HTTP Message Signatures: https://www.rfc-editor.org/rfc/rfc9421.html  
   Defines signatures/MACs over HTTP message components and discusses replay risks, nonce, created/expiry parameters and component coverage. The current PSZ HMAC request format is a project-specific scheme, not an RFC 9421 implementation. Evaluate RFC 9421 before evolving the custom internal request-signature protocol; do not claim conformance.
3. OWASP API Security Top 10 (2023): https://owasp.org/API-Security/  
   Highlights broken object-level authorization, broken authentication, unrestricted resource consumption and broken function-level authorization. These are directly relevant to account-scoped grant issuance and server-only redemption permissions.
4. OWASP API Security Developer Guide: https://devguide.owasp.org/en/07-training-education/07-api-top-ten/  
   Provides a developer-oriented overview of API risks and mitigations.

These standards inform the design but do not prove PSZ compliance. The implementation must be reviewed against the exact chosen deployment, provider and UE 5.8 transport.

---

## Conclusion

The repository already has separate building blocks for player sessions, platform identity linking, internal HMAC service requests, admission grants and PostgreSQL one-time redemption. It does not yet have the runtime composition that connects them.

The safe next implementation is not one shared endpoint with a generic token. It is two distinct flows: a session-authenticated player issuance route that derives account/provider/allocation state from trusted backend records, and a private server redemption route that authenticates the exact process generation and atomically consumes the grant for a bound connection attempt.

The existing internal reservation gateway currently authenticates a service principal and then verifies Steam/EOS platform proof; architecture document 007 describes that resolver differently. Correct this mismatch before wiring routes.

**Change scope:** documentation only. No TypeScript runtime code, route, SQL migration, secret, provider credential, cloud resource, UE 5.8 project/build or production service was changed or deployed.
