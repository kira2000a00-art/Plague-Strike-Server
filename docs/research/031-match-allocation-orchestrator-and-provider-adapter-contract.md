# Research 031 — Match Allocation Orchestrator and Hosting Provider Adapter Contract

**Project:** Plague-Strike Zombie (PSZ)  
**Status:** architecture research and contract proposal only; no runtime implementation  
**Repository baseline:** Research branch `research/steamworks-backend-scope-audit`; PR #5  
**Engine baseline:** Unreal Engine 5.8 (fixed; no version change)  
**Hosting model:** PSZ-authoritative matchmaking and allocation; official Dedicated Servers only; no player-hosted or P2P fallback  
**Related research:** 012, 014, 026, 027, 028, 029, 030  
**External documentation checked:** 15 December 2026

## 1. Executive summary

Research 031 defines how PSZ Backend should translate one finalized match into one authorized dedicated-server allocation without allowing provider-specific APIs or client input to become the authority.

The recommended design is a **PSZ-owned allocation orchestrator plus a narrow provider adapter**, backed by a durable allocation state machine and transactional outbox. The orchestrator owns the business decision and lifecycle. The provider adapter translates commands and observations for Edgegap, Amazon GameLift Servers, PlayFab Multiplayer Servers or a later Agones implementation.

The core invariant is:

> One PSZ allocation is the durable authority for one match. A provider resource is only infrastructure assigned to that allocation; it cannot create, modify or authorize the match on its own.

The design must tolerate ambiguous network outcomes. If a provider create request times out, PSZ cannot assume that no resource was created. It must reconcile using a stable provider correlation/idempotency identity before retrying. Otherwise transient API failures can create duplicate billable servers.

### Recommended decisions

1. Keep matchmaking, roster freeze, region policy, player admission, match result acceptance and allocation state PSZ-owned.
2. Define a versioned provider-neutral contract; provider SDK objects never leave adapter modules.
3. Use a durable allocation record, unique idempotency key, transactional outbox, worker lease and provider-resource reconciliation.
4. Do not call provider APIs inside the player-facing request transaction.
5. Keep provider credentials and allocation secrets server-side; use workload identity or short-lived scoped credentials where supported.
6. Do not trust provider status alone as application readiness, and do not trust a game-server heartbeat as proof of integrity or match outcome.
7. Allocate only after a match roster is finalized; bind the server to exactly one allocation/match by default.
8. Issue player join grants only after provider endpoint, PSZ instance identity, build/protocol, readiness and match binding have been verified.
9. Start with one provider adapter in a prototype; do not implement multiple provider integrations before the first end-to-end lifecycle is measured.
10. Do not merge PR #5 or deploy runtime changes as part of this research task.

## 2. Evidence reviewed

### Repository source

The following current branch files were inspected:

- `src/dedicated-server-registry.ts`
- `src/postgres-api-runtime.ts`
- `src/api-http-application.ts`
- `src/server.ts`
- `src/reservation-issue-gateway.ts`
- `src/service-request-auth.ts`
- migration 014 and the Research 029 identity audit.

The inspected registry can provision a server row with a random heartbeat bearer token and store only its digest. Heartbeat processing locks the row, rejects non-increasing sequence numbers and bounds reported player count. Research 029 documented important gaps: no runtime composition, public heartbeat route, orchestrator provisioning endpoint, provider adapter, credential lifecycle, complete state transition policy or UE 5.8 process integration.

The existing API runtime composes Steam auth, sessions and account linking. Its HTTP application routes health, auth, sessions and account links; no official server allocation, provider webhook, orchestrator worker or heartbeat endpoint is composed there.

The existing service-request authenticator provides a useful primitive: signed canonical requests, key IDs, permission checks, time bounds and nonce replay protection. It is not yet a complete provider callback verifier or an allocation orchestrator.

The reservation issue gateway demonstrates a trusted-service pattern: authenticate the service, resolve player and allocation from server-side state, then issue admission. It does not itself create provider resources or prove that a server is ready.

### Existing research

- Research 012 defines capacity, queue backpressure, load testing and autoscaling measurements.
- Research 014 defines spend limits, allocation quotas, circuit breakers and orphan cleanup.
- Research 027 defines secret lifecycle and workload credential requirements.
- Research 028 documents API trust boundaries and unverified production ingress.
- Research 029 audits current server registry and heartbeat trust.
- Research 030 defines provider-neutral hosting lifecycle and candidate hosting models.

This is a static source/document review. It is not a production environment inspection, live provider API test, penetration test, load test, UE build or cloud deployment.

## 3. Scope and non-goals

### In scope

- match allocation command and durable lifecycle;
- provider-neutral adapter contract;
- asynchronous worker and reconciliation model;
- provider resource identity mapping;
- readiness, binding, admission and release boundaries;
- provider API timeouts, retries, duplicate prevention and cleanup;
- service authentication and callback/webhook security;
- normalized provider errors and telemetry;
- initial adapter selection and implementation order.

### Not in scope

- implementing a matchmaking algorithm or ranking policy;
- implementing player identity/account linking;
- implementing UE 5.8 gameplay, network replication or the dedicated-server binary;
- selecting a hosting provider or production region;
- creating cloud resources, credentials, accounts, billing or quotas;
- implementing runtime migrations, endpoints, workers or provider SDKs;
- defining a final cost per match or guaranteed queue-time SLA.

## 4. Authority model and trust boundaries

| Concern | Authority | Must not be authoritative |
|---|---|---|
| Player identity | PSZ identity/session services | Provider tags, client-supplied account IDs |
| Match roster and teams | PSZ matchmaking service | Provider metadata or server-provided arbitrary roster |
| Allocation intent | PSZ allocation orchestrator | Client or provider |
| Provider resource existence | Hosting provider, reconciled by PSZ | Game client |
| PSZ server-instance identity | PSZ registry | Provider server ID alone |
| Process liveness | Provider observations plus authenticated process heartbeat | One unverified heartbeat field |
| Application readiness | PSZ policy combining provider state, enrollment and game process readiness | VM/container running state alone |
| Player admission | PSZ-issued short-lived grant, validated by game server | Client-selected IP/port or provider endpoint alone |
| Match result | Authoritative game server result, validated and accepted by PSZ | Client result claims, provider state |
| Allocation completion | PSZ finalization transaction | Provider resource termination alone |
| Billing usage | Provider usage records/invoice reconciled with PSZ allocation ledger | Estimated process uptime alone |

A provider can report that a VM or container exists. It cannot decide which PSZ match that server is allowed to host. A process holding a heartbeat credential can report observations; it cannot promote itself into an allocation-owned state or issue player admission.

## 5. Core domain model

The following is a proposed logical model, not a migration specification.

### 5.1 Allocation

One durable record per requested match allocation:

- `allocation_id`: PSZ-generated immutable UUID;
- `match_id`: immutable PSZ match identifier;
- `idempotency_key`: client-independent key generated by trusted matchmaking/orchestrator;
- `request_hash`: digest of normalized immutable request fields;
- `provider_name`: selected adapter identifier;
- `provider_operation_id`: provider request/operation correlation where available;
- `provider_resource_id`: exact provider resource identifier once known;
- `server_instance_id`: PSZ server registry identity;
- `build_id`, `protocol_version`, `region`, `game_mode`, `map_id`, `max_players`;
- `roster_snapshot_id` and roster digest, not arbitrary client-supplied roster;
- `state`, `state_version`, `fencing_token`;
- `created_at`, `deadline_at`, `ready_at`, `started_at`, `finished_at`, `terminated_at`;
- `failure_code` and safe diagnostic correlation ID;
- timestamps for provider request, response, last reconciliation and cleanup.

Unique constraints should prevent multiple active allocations for the same match and duplicate idempotency keys within the defined principal/scope. The exact constraint must reflect the actual match retry and rematch policy.

### 5.2 Allocation attempt

An allocation may have multiple attempts only after the previous attempt is conclusively failed or safely terminated. Each attempt records:

- attempt number and unique attempt ID;
- provider and region;
- provider request correlation;
- start/deadline/finish timestamps;
- normalized outcome;
- retryability and reason;
- provider resource ID if any.

Never create a new attempt merely because a client timed out waiting for the API response.

### 5.3 Provider resource mapping

Keep a separate mapping from PSZ allocation/server identity to provider resource identity. Store provider-specific fields only in an adapter-owned metadata area with strict schema and size bounds. Never use provider metadata as the sole source of match roster or authorization.

### 5.4 Outbox and worker lease

A transactional outbox record is written in the same database transaction as the allocation state change. A worker claims outbox work using a lease and fencing token, processes it outside the database transaction, then commits the observed outcome with a compare-and-swap on allocation state/version.

This prevents a database commit from claiming that an external provider action was dispatched when the process crashed before sending it. It does not make external APIs transactional; ambiguous provider outcomes still require reconciliation.

## 6. Allocation request contract

The trusted caller is the PSZ matchmaking service after the match is finalized. The player client does not call this endpoint and does not supply provider credentials, provider resource IDs or an arbitrary server address.

Normalized command fields:

- `matchId`;
- `rosterSnapshotId`;
- `gameMode`, `mapId`;
- `buildId`, `protocolVersion`;
- `maxPlayers`;
- `approvedRegionCandidates[]` with trusted latency/eligibility evidence references;
- `allocationDeadline`;
- `idempotencyKey`;
- optional bounded server configuration reference.

The orchestrator must load the roster snapshot and validate it against PSZ match state. It must verify that the match is not already allocated, cancelled or completed; the roster is frozen; all players are eligible; the target build supports the selected mode/map; capacity limits allow provisioning; region selection complies with fairness policy; and global/provider budget circuit breakers permit new allocations.

### Response semantics

The request endpoint should return a durable PSZ allocation identity and state, not block until a provider resource is ready.

Possible outcomes:

- `accepted`: new allocation persisted and work queued;
- `existing`: same idempotency key and same request hash resolve to the existing allocation;
- `conflict`: same idempotency key with different immutable request data, or match already bound elsewhere;
- `rejected`: policy, roster, capacity or authorization rejection;
- `unavailable`: PSZ cannot safely persist or authorize the request.

A retry with the same key and same request hash must return the same allocation. A retry with the same key but different request hash must fail closed. Provider API latency must not hold open the original client/matchmaking request.

## 7. Provider adapter contract

The adapter is an internal server-side interface. Its methods should be asynchronous, bounded by deadlines and return normalized results. Provider SDK types must remain inside the adapter implementation.

Conceptual TypeScript shape (illustrative only; not committed runtime code):

```ts
type ProviderOperationRef = {
  provider: string;
  operationId: string;
  resourceId?: string;
};

type ProvisionRequest = {
  allocationId: string;
  attemptId: string;
  idempotencyKey: string;
  buildId: string;
  protocolVersion: string;
  region: string;
  maxPlayers: number;
  serverConfigRef: string;
  expiresAt: string;
};

type ProvisionResult =
  | { outcome: "accepted"; operation: ProviderOperationRef }
  | { outcome: "allocated"; operation: ProviderOperationRef; endpoint: ServerEndpoint }
  | { outcome: "rejected"; error: NormalizedProviderError }
  | { outcome: "unknown"; operation?: ProviderOperationRef; retryAfterSeconds?: number };

interface HostingProviderAdapter {
  provision(request: ProvisionRequest): Promise<ProvisionResult>;
  inspect(operation: ProviderOperationRef): Promise<ProviderObservation>;
  getEndpoint(resource: ProviderOperationRef): Promise<ServerEndpoint | null>;
  requestDrain(resource: ProviderOperationRef, reason: string): Promise<ProviderCommandResult>;
  terminate(resource: ProviderOperationRef, reason: string): Promise<ProviderCommandResult>;
  verifyCallback?(request: ProviderCallbackRequest): Promise<VerifiedProviderEvent>;
  getUsage?(resource: ProviderOperationRef): Promise<ProviderUsageObservation | null>;
}
```

The production contract must also specify cancellation, provider operation lookup, pagination, rate-limit behavior, request signing, timeout policy, supported regions, API version and capability discovery. Optional methods are capabilities, not assumptions.

### Adapter requirements

- no access to player cookies or client session tokens;
- provider credentials loaded only from protected server-side secret/workload identity;
- stable correlation IDs passed as provider tags/custom metadata where supported;
- request deadlines and bounded retry with jitter;
- distinguish permanent rejection, transient failure and unknown outcome;
- never retry create blindly after timeout;
- normalized timestamps and provider status mapping;
- bounded response parsing and strict validation;
- no raw provider error body or secret in player-facing response;
- structured logs with allocation/attempt/resource correlation;
- contract tests with deterministic fake provider;
- capability declaration for region, build, protocol, ports, lifecycle, callback and termination behavior.

## 8. Provider-specific mapping notes

The following is a mapping guide based on public provider documentation, not a completed adapter or compatibility certification.

### 8.1 Edgegap

Public Edgegap deployment documentation describes a deployment request and deployment lifecycle, readiness state, deployment stop through backend API or a self-stop URL, and graceful process termination with SIGTERM followed by SIGKILL after a short termination period.

Adapter mapping:

- `provision`: create a deployment for the immutable server build and approved region/placement constraints;
- `inspect`: query deployment status and metadata by deployment ID;
- `getEndpoint`: return the assigned endpoint/port only after deployment is Ready;
- `requestDrain`: PSZ tells the game process to stop admission and finish the match; provider stop is not the drain protocol;
- `terminate`: stop the deployment after PSZ finalization, then reconcile stopped state.

Important: Edgegap documentation says an unexpected server crash may cause a restart while server state can be lost. PSZ must treat a restarted process as a new process generation, re-enroll it, and reject stale heartbeat/admission credentials. Do not assume an in-memory match survives restart.

The Edgegap deployment guide's readiness state is not enough by itself to prove PSZ match configuration and roster binding. The game process must report its own application readiness after enrollment and initialization.

### 8.2 Amazon GameLift Servers

AWS documents server process lifecycle callbacks and SDK operations including process initialization/readiness, health reporting, start-game-session, activation, player validation, session ending and process-termination notification. AWS GameLift's server process calls `ProcessReady()` to report that it can host a session; `onStartGameSession` receives the session configuration; the process calls `ActivateGameSession()` after game-specific initialization. AWS can notify the process to terminate.

Adapter mapping:

- `provision`: request placement or create a session on an approved fleet/location;
- `inspect`: retrieve placement/session/fleet state;
- `getEndpoint`: publish the endpoint only after placement/session state and PSZ readiness checks pass;
- `requestDrain`: deny new player sessions and coordinate PSZ match completion;
- `terminate`: end the session and respond to provider process termination lifecycle.

GameLift's own server lifecycle SDK is a provider-specific process integration. It should be isolated behind a PSZ server-hosting interface in the UE server module. It must not become the PSZ allocation authority.

### 8.3 PlayFab Multiplayer Servers

The official `RequestMultiplayerServer` REST API accepts a server-side Entity Session Token, preferred regions, session ID, build/build alias and optional initial players/session cookie; the response includes server ID, state, region, public address and ports. The API documentation allows title tokens and, if client access is enabled, player entity tokens. PSZ should keep client allocation disabled and call it only from a trusted backend service.

Adapter mapping:

- `provision`: call RequestMultiplayerServer using a server-side title/entity token and PSZ-generated session ID;
- `inspect`: query server details/state by PlayFab server/session identity;
- `getEndpoint`: use returned public endpoint/ports only after PSZ enrollment and application readiness;
- `requestDrain`: game process follows PSZ drain protocol; do not treat API allocation as a complete match;
- `terminate`: call Shutdown Multiplayer Server after match finalization.

Use `InitialPlayers` only as a provider-side bootstrap hint. The authoritative roster and per-player admission grants remain PSZ-owned. Never put a long-lived PlayFab developer secret in a client or game-server image.

### 8.4 Agones

Agones exposes Kubernetes GameServer/Fleet and allocation resources. Its GameServer lifecycle SDK includes readiness/health/shutdown signaling, while allocation is performed through the Agones allocation API/controller.

Adapter mapping:

- `provision`: create/scale a Fleet or request allocation from an eligible Fleet using an allocation policy;
- `inspect`: query GameServer and allocation state through Kubernetes/Agones APIs;
- `getEndpoint`: use the allocated GameServer's exposed address/ports only after PSZ enrollment/readiness;
- `requestDrain`: mark the server unavailable for new allocation and invoke the server shutdown/drain protocol;
- `terminate`: let Agones/Kubernetes delete the GameServer according to the configured lifecycle.

Agones requires PSZ to operate and secure Kubernetes and its API credentials. Do not expose Kubernetes credentials to public clients or UE server processes.

## 9. Durable orchestration workflow

### 9.1 Accept allocation

Within one database transaction:

1. authenticate trusted matchmaking principal and required permission;
2. validate request schema and idempotency key;
3. load and validate immutable match/roster snapshot;
4. verify match has no active allocation;
5. reserve one allocation slot against global, regional and account/party limits;
6. insert allocation in `requested`;
7. insert outbox event `allocation.provision.requested`;
8. commit.

The transaction must not make provider network calls.

### 9.2 Provision worker

1. claim outbox row with a bounded lease;
2. verify lease owner and fencing token;
3. re-read allocation state/version and deadline;
4. choose provider adapter according to explicit policy and eligible region;
5. create an attempt record and stable provider correlation identity;
6. persist dispatch intent before the external call;
7. call adapter with a bounded timeout;
8. persist accepted/allocated/rejected/unknown result using compare-and-swap;
9. schedule inspection/reconciliation for asynchronous or ambiguous results.

A worker crash after the provider created a resource but before PSZ persisted its ID must be recoverable through correlation lookup or provider resource inventory reconciliation. If a provider cannot support reliable correlation or inventory search, document that limitation and use a conservative no-blind-retry policy.

### 9.3 Enroll and verify server

When the server process starts:

1. receive only the short-lived, allocation-scoped bootstrap material;
2. prove provider/workload identity where the provider supports it;
3. exchange bootstrap material for a PSZ instance identity and short-lived process credential;
4. PSZ verifies allocation, attempt, provider resource, build, protocol and region;
5. server binds the immutable match configuration and roster digest;
6. server reports application readiness only after the map/game mode/network stack and admission validator are initialized;
7. PSZ atomically transitions the allocation and server registry to ready/allocated using the current fencing token.

A provider resource ID or a self-reported build string alone is insufficient proof. Prefer provider-signed workload identity/attestation when available; otherwise explicitly record the weaker trust model.

### 9.4 Publish endpoint and issue admission

Only after readiness and allocation binding:

- return endpoint and port to the authenticated player client;
- issue a short-lived, single-player/match/server-bound admission grant;
- include an allocation generation/fencing reference;
- ensure the server validates signature, audience, expiry, match, server instance and player identity;
- reject grants for stale allocation generations, terminated instances or another match.

The client may receive a routable endpoint, but the endpoint is not an authorization token. Do not trust client-supplied provider IDs or match IDs during join.

### 9.5 Complete, drain and terminate

1. stop new admission when the match enters finalization/drain;
2. receive the authoritative match completion result;
3. validate match ID, server identity, build/protocol, roster and result envelope;
4. persist result idempotently and emit the match-completed outbox event;
5. revoke/expire admission grants and server process credentials;
6. request provider termination;
7. reconcile provider resource state until deletion is confirmed;
8. release allocation concurrency/spend reservation only after the resource is confirmed terminated or a documented terminal exception is accepted;
9. retain a minimal audit record and provider usage mapping.

A provider resource being stopped does not prove the match result was persisted. A result being persisted does not prove compute has stopped. These are separate transitions.

## 10. State machine and transition ownership

Proposed allocation states:

- `requested`
- `provisioning`
- `provider_pending`
- `enrolling`
- `ready`
- `allocated`
- `in_match`
- `draining`
- `finalizing`
- `terminating`
- `terminated`
- terminal failure states: `rejected`, `provisioning_failed`, `readiness_failed`, `aborted`, `cleanup_failed` (cleanup_failed may require operator intervention and must not be mistaken for resource deletion).

Every transition requires:

- allowed source state;
- expected `state_version`;
- valid current fencing token;
- authorized actor class (matchmaker, orchestrator worker, server enrollment, match-result service, operator);
- transition reason and correlation ID;
- timestamp from trusted server/database clock;
- transactional outbox event where external work is required.

The server process may report readiness, health and match lifecycle observations. It must not independently set the allocation to `allocated`, `terminated` or `finalized`. Provider callbacks may update provider observations, but cannot override PSZ allocation ownership.

### Fencing and stale process protection

A fencing token is monotonically advanced when a new attempt or process generation takes ownership. Every heartbeat, readiness callback, match-result submission and drain acknowledgement includes the current generation. Old process generations are rejected even if their bearer token or network connection remains valid.

This directly addresses the Research 029 heartbeat-sequence poisoning and stale-process risks. Sequence numbers alone are not a substitute for credential rotation and fencing.

## 11. Idempotency, retries and ambiguous outcomes

### Idempotency layers

- API request idempotency: same caller scope + key + normalized request hash returns the same allocation.
- Outbox processing idempotency: event ID and attempt ID identify one worker operation.
- Provider idempotency: use native provider idempotency token if documented and supported; otherwise correlation tags plus inspect/list reconciliation.
- Enrollment idempotency: same allocation + attempt + process generation returns same PSZ enrollment result.
- Admission idempotency: a grant is bound to one player/match/server and has a bounded use policy.
- Match result idempotency: unique match result identity and digest prevent duplicate completion.
- Termination idempotency: repeated terminate requests converge on the same provider resource terminal state.

### Retry policy

Retry only when the normalized adapter error says the operation is retryable or inspection proves the previous operation did not create a resource. Use bounded exponential backoff with jitter and a hard allocation deadline. Honor provider Retry-After/rate-limit signals. Do not retry permanent validation, permission, quota-policy or unsupported-region failures as if transient.

### Timeout after create

This is the critical ambiguous case:

- mark attempt outcome `unknown`;
- keep the allocation's capacity/spend reservation;
- query by provider operation ID, idempotency key or correlation tag;
- list/reconcile resources if the provider supports it;
- if resource found, attach it to the same attempt and continue;
- if absence is conclusively established, retry within the same attempt policy;
- if outcome cannot be established, quarantine the attempt and require bounded operator/reconciler resolution rather than create unbounded duplicates.

## 12. Security contract

### Service-to-service calls

Reuse the existing signed service-request authentication pattern where appropriate, but define distinct principals and permissions:

- `matchmaking:allocation:create`
- `orchestrator:allocation:dispatch`
- `orchestrator:allocation:observe`
- `server:instance:enroll`
- `server:heartbeat:write`
- `server:match:result:submit`
- `operator:allocation:override`

Do not give one generic backend key every permission. Use separate keys/workload identities and rotate them independently. Nonce replay protection is useful for signed requests, but asynchronous jobs also require durable idempotency because a valid request may be retried with a new nonce.

### Provider callbacks/webhooks

If a provider supports callbacks:

- verify the provider's documented signature/authentication scheme before parsing trusted event fields;
- validate timestamp/replay window and event identity;
- store callback event ID under a unique constraint;
- treat callbacks as hints to inspect current provider state, not as final PSZ allocation state;
- reject unknown resource IDs and stale attempt generations;
- never trust an unsigned public callback or a client-supplied provider status.

If provider callbacks lack adequate authenticity guarantees, poll the provider API from the trusted backend instead.

### Server bootstrap secrets

- never embed provider master credentials in the UE client or image;
- bootstrap credential is allocation-scoped, short-lived, one-time where feasible and audience-bound;
- exchange it for a process credential with narrow permissions;
- store only credential hashes where verification design allows;
- support expiry, rotation and emergency revocation;
- keep logs, crash reports, tags and error messages free of tokens;
- require provider workload identity/attestation where available; otherwise document compensating controls.

### Network and admission

- server ports are opened only as required by provider configuration;
- no broad inbound management port on public internet;
- player join grant is signed, short-lived and bound to match/server/player;
- server validates grants independently;
- endpoint discovery does not bypass PSZ account/session authorization;
- management APIs are not reachable from the public game client.

## 13. Failure handling and circuit breakers

| Condition | Required response |
|---|---|
| Duplicate allocation request | Return existing allocation if key and request hash match |
| Same idempotency key, different payload | Reject conflict; do not mutate existing allocation |
| Provider create timeout | Mark unknown and reconcile before retry |
| Provider 429/quota error | Respect retry-after, reduce dispatch, open regional/provider breaker when policy threshold reached |
| Provider permanent 4xx/invalid build | Fail attempt; no blind retry |
| Provider returns endpoint before game readiness | Keep allocation pending; do not issue join grants |
| Enrollment mismatch | Quarantine resource, reject admission, terminate and audit |
| Server process restarts | New process generation/fencing; old grants and heartbeat generation rejected |
| Heartbeat sequence jump | Reject/rotate credential under policy; do not let a single heartbeat permanently poison process generation |
| Player admission overload | Reject/queue according to match policy; never exceed provisioned capacity |
| Match result delayed | Preserve finalizing state and retry result path; do not release allocation as completed |
| Provider termination timeout | Keep termination pending; reconcile and alert |
| Provider outage | Stop dispatch to affected region/provider; use alternate only if pre-approved fairness and compatibility rules allow |
| Global spend breaker | Stop new allocations, preserve active matches where safe, alert operator |

The provider adapter must classify errors into stable categories: `authentication`, `authorization`, `invalid_request`, `unsupported_build`, `unsupported_region`, `capacity_unavailable`, `rate_limited`, `timeout_unknown`, `transient_unavailable`, `resource_not_found`, `termination_pending`, `permanent_failure`.

## 14. Observability and operational metrics

Every log/trace/metric should correlate by allocation ID, match ID, attempt ID, PSZ server-instance ID and provider resource ID. Avoid personal data and secrets in labels.

Required metrics:

- allocation requests accepted/rejected/conflicted;
- request-to-provider-dispatch latency;
- provider create latency and unknown outcomes;
- provider resource-to-process-start latency;
- process-start-to-application-ready latency;
- application-ready-to-first-player latency;
- p50/p95/p99 allocation-to-ready and queue time;
- allocation failure by normalized category/provider/region/build;
- duplicate/orphan resource count and age;
- stale process/heartbeat and fencing rejection count;
- termination request-to-confirmed-delete latency;
- active allocations, attempts, warm resources and concurrency reservations;
- provider usage versus PSZ allocation ledger variance;
- spend rate and circuit-breaker activations.

Do not put allocation IDs or player IDs in high-cardinality metric labels if they create uncontrolled metric cost; keep them in traces/logs with access control.

## 15. Initial provider implementation strategy

The first implementation should target exactly one provider selected after the Research 030 prototype gate. The interface is provider-neutral, but the first adapter should exploit the chosen provider's strongest native lifecycle and identity features.

Suggested order:

1. Build fake adapter and state-machine tests before any live provider call.
2. Implement durable allocation/outbox/worker/reconciliation foundation.
3. Implement provider resource mapping and idempotent termination.
4. Implement workload enrollment and process-generation fencing.
5. Implement server readiness and endpoint publication.
6. Connect admission grant issuance to the verified allocation.
7. Add match finalization and result persistence.
8. Add provider usage reconciliation and cost breaker.
9. Run provider failure/duplicate/timeout/quota tests.
10. Only then evaluate a second provider adapter.

Do not build all four adapters in parallel. That multiplies credential, test, deployment and operational complexity before one complete match lifecycle has been proven.

## 16. Acceptance criteria before production

### Contract and state machine

- duplicate requests produce one allocation;
- same key/different request hash is rejected;
- every transition checks state version and fencing token;
- invalid actor cannot mutate allocator-owned states;
- provider status cannot independently authorize players;
- old process generations cannot heartbeat, admit or submit match results.

### Worker and provider behavior

- worker crash before provider call does not lose the outbox event;
- worker crash after provider creation but before response persistence reconciles the same resource;
- timeout does not create duplicate resources;
- rate limit and quota exhaustion stop retry storms;
- provider resource not found is handled without deleting unrelated mappings;
- termination is retried until confirmed or escalated.

### Enrollment and admission

- wrong provider resource, build, protocol, region or allocation is rejected;
- readiness is application-level and occurs after game initialization;
- endpoint is not published before readiness;
- grants are match/player/server/generation-bound and expire;
- server rejects expired, replayed, wrong-audience and stale-generation grants.

### Cost and operations

- global, regional and per-account caps are enforced before provisioning;
- ambiguous resources continue consuming a reserved capacity budget until reconciled;
- orphan resources are discovered and terminated;
- provider usage reconciles with PSZ allocation records;
- global/provider/region circuit breakers are tested;
- operator overrides are permissioned and audited.

No acceptance criterion is marked implemented or passed by this research document.

## 17. Verification ledger

| Item | Status |
|---|---|
| Existing dedicated-server registry | Source inspected |
| Existing service-request HMAC authentication and nonce replay checks | Source inspected |
| Existing reservation issue gateway trusted-service pattern | Source inspected |
| Official allocation API in current API runtime | Not present in inspected runtime |
| Provider adapter interface | Proposed only |
| Durable allocation state machine/outbox | Not implemented |
| Provider-specific adapters | Not implemented |
| Provider callback verification | Not implemented |
| Workload identity/enrollment integration | Not implemented |
| Fencing token and process-generation lifecycle | Not implemented |
| Server endpoint publication after readiness | Not implemented |
| Match allocation to player admission end-to-end | Not implemented |
| Match result/finalization orchestration | Not implemented |
| Provider resource reconciliation/termination worker | Not implemented |
| UE 5.8 dedicated-server integration | Not built or tested |
| Live provider API tests | Not performed |
| Production security/load tests | Not performed |

## 18. Official references reviewed

1. AWS, Add Amazon GameLift Servers to your game server with the server SDK: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/gamelift-sdk-server-api.html  
   Documents process initialization/readiness, health callbacks, session start/activation, player validation, session ending and termination callbacks.
2. AWS, How hosting with Amazon GameLift Servers works: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/gamelift-howitworks.html  
   Describes backend placement request, provider placement, game-server activation and delivery of connection information.
3. AWS, CreateGameSession API: https://docs.aws.amazon.com/gameliftservers/latest/apireference/API_CreateGameSession.html  
   Documents provider-side game-session creation and placement behavior.
4. Microsoft, PlayFab Request Multiplayer Server REST API: https://learn.microsoft.com/en-us/rest/api/playfab/multiplayer/multiplayer-server/request-multiplayer-server  
   Documents trusted Entity Session Token, session ID, preferred regions, build, initial players/session cookie and returned server/endpoint state.
5. Microsoft, PlayFab Multiplayer Server REST API operations: https://learn.microsoft.com/en-us/rest/api/playfab/multiplayer/multiplayer-server  
   Lists request, shutdown, build, alias and quota operations.
6. Microsoft, Allocating game servers and configuring debugging tools: https://learn.microsoft.com/en-us/gaming/playfab/multiplayer/servers/allocating-game-servers-and-configuring-vs-debugging-tools  
   Describes backend-owned allocation as the normal trusted pattern and warns that direct client allocation requires explicit enablement.
7. Edgegap, Deployments lifecycle: https://docs.edgegap.com/learn/orchestration/deployments  
   Describes Ready/Error/Stopped deployment states, backend stop and graceful process termination behavior.
8. Agones, API reference: https://www.agones.dev/site/docs/reference/agones_crd_api_reference/  
   Documents GameServer, Fleet, allocation and autoscaling resource APIs.

**Reference caveat:** product APIs, SDK versions, regions and lifecycle semantics can change. Before implementation, pin exact API/SDK versions and verify the provider contract in a disposable account and target region. Public documentation is not evidence that PSZ has an integration or that UE 5.8 is compatible without a real build test.

---

**Conclusion:** PSZ should own the allocation record and lifecycle, dispatch provider operations asynchronously through a durable outbox, reconcile ambiguous external outcomes, enroll and fence each server process, and publish player connection details only after application readiness and match binding. The existing backend contains useful authentication, reservation and server-registry primitives, but the allocation orchestrator and provider adapter are not implemented or connected. This document defines the target contract; it does not claim runtime completion.
