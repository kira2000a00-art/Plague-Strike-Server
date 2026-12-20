# Architecture 001 — Server topology and player flows

**Date:** 2026-12-15  
**Status:** Proposed architecture baseline; no production infrastructure selected or deployed.  
**Scope:** backend, provider integration, dedicated-server lifecycle, matchmaking, community server directory, security and operations. Gameplay systems are out of scope.

## 1. Non-negotiable constraints

- Unreal Engine remains **5.8** unless the project owner explicitly changes it.
- Windows PC, Android and iOS are target clients.
- Real matches use an authoritative Unreal Dedicated Server. No player-hosted listen-server/P2P match authority.
- Reuse Steam, EOS and platform services where they genuinely provide the required capability.
- Do not duplicate provider features without a documented gap.
- Do not assume a provider service includes dedicated-server compute, bandwidth, a game-specific queue, or a persistent game database.
- No always-on developer-owned fleet is assumed. Community servers are community-operated; official matches require a separately chosen on-demand/managed capacity model and a budget owner.
- Start with a modular backend, not microservices. Preserve interfaces that allow components to be split later.
- Keep secrets and trusted decisions on backend/server. Clients send requests and intent, never authoritative outcomes.

## 2. High-level topology

Logical flow:

- Windows / Android / iOS client authenticates with Steam, EOS or an approved platform identity method.
- Client calls the Game Backend over HTTPS.
- Backend validates identity, applies global policy, coordinates matchmaking and authorizes server joins.
- Match Coordinator requests capacity through a Server Allocator interface.
- Hosting/orchestration provider starts or allocates an Unreal Dedicated Server.
- Client receives a short-lived join authorization and connects to the server over the selected game transport.
- Dedicated Server owns real-time match simulation and reports authenticated lifecycle/results to backend.
- Community servers follow a separate registration/heartbeat/directory path.

These are logical modules, not a requirement to deploy every box as a separate process.

## 3. Two separate connection products

### A. Official matchmaking

1. Client authenticates with an approved provider.
2. Backend validates the provider credential and resolves it to an internal PlayerId.
3. Backend checks global sanctions, account status, build compatibility and matchmaking eligibility.
4. Client submits a queue request: mode, region preference, party ID, platform/crossplay preference and allowed filters.
5. Match Coordinator forms a match using game-specific rules: mode, party constraints, rating/skill if enabled, latency/region and queue wait.
6. Coordinator asks the Server Allocator for capacity.
7. Allocator returns allocation ID, address/port, region, build version and lifecycle status.
8. Backend issues short-lived join credentials bound to player, match, server and expiry.
9. Client connects to the Dedicated Server. Server validates the credential and match assignment before admitting the player.
10. Server reports lifecycle and match outcome to backend using server credentials. Backend validates schema, match/server identity, idempotency and allowed state transition.
11. Backend stores results and releases server capacity according to the lifecycle policy.

EOS Sessions can represent and find dedicated-server sessions, but Epic documents Sessions for dedicated servers and says dedicated servers cannot use EOS Lobbies. EOS Sessions are not assumed to implement our entire game-specific queue, skill policy, server capacity billing or orchestration. The Match Coordinator remains our game-specific control plane unless a later evaluation proves a provider can safely own more of it.

### B. Community server browser

1. Server owner installs and starts a community Dedicated Server build.
2. Server authenticates to our directory service using a per-server credential or signed registration flow.
3. Directory verifies server identity, supported build, allowed configuration and observed network endpoint.
4. Server sends periodic heartbeat and current public metadata.
5. Directory marks a server stale/offline when heartbeat expires; it does not trust a client-submitted status.
6. Windows PC may use Steam's community server browser and Valve server APIs where suitable.
7. Mobile clients query our backend's normalized directory API. The backend does not expose the Steam Publisher API key or raw upstream payload.
8. Client requests join authorization; server checks password, capacity, ban policy and join credential before admission.

The repository contains normalized directory contracts and filter/sort helpers. The `feature/community-directory-read-api` implementation branch adds a PostgreSQL-backed Community Agent provider, a shared PostgreSQL last-known-good snapshot store, and a read-only `/v1/community-servers` route composed into the PostgreSQL API runtime. Syntactically valid Agent credentials are rate-limited by trusted client identity (600 requests per 60-second window) before the credential digest lookup; malformed token formats are rejected before database access. The Node API adapter strips any client-supplied `x-psz-runtime-client-key` header and injects the value produced by the deployment's trusted-proxy resolver, so this limit must not trust arbitrary forwarded headers. Community Agent heartbeats carry the public listing configuration on every heartbeat; omitting the listing object fails closed and hides the server. Entries are returned only when explicitly listed, not revoked, running, within the configured heartbeat freshness window, and internally consistent with the advertised player capacity. Public reads refresh the PostgreSQL-backed snapshot at a configurable interval (15 seconds by default), rather than issuing a database refresh for every request. The implementation does not provide a Valve/Steam public-server provider. Steam's `ISteamMatchmakingServers` browser API is part of the Steamworks SDK; the Web API `ISteamApps/GetServerList` requires a publisher Web API key and must be called from a secure server. Do not describe a Valve adapter or a live directory as implemented until those integrations are present and verified. This remains separate from Community Agent registration and is not yet a complete join-authentication or production hosting system.

## 4. Ownership boundaries

| Component | Owns | Must not be confused with |
|---|---|---|
| Steamworks | Steam identity/platform APIs, PC social features, server-browser ecosystem, selected server networking/auth APIs | Dedicated-server compute, our global game account database, complete game-specific matchmaking |
| EOS | Selected cross-platform identity/social/session/voice/trust/stat services | Unreal game simulation, server fleet compute, our entire custom queue and game rules |
| Game backend | Internal player identity, sanctions, matchmaking policy, allocation decisions, join authorization, canonical progression/results, admin/audit | Per-frame real-time gameplay simulation |
| Unreal Dedicated Server | Authoritative live match state, player admission, gameplay validation, match lifecycle events | Account login provider, global player database, fleet autoscaler |
| Hosting/orchestration provider | Machine/container capacity, process lifecycle, health, port/address allocation, scaling | Match quality policy, global player identity and game sanctions |
| Community server owner | Hardware/hosting, server configuration, local moderation and local bans | Global sanctions or official match results |

## 5. Backend modules — initial modular monolith

One deployable backend application can initially contain these modules behind explicit interfaces:

- Identity: validate Steam/EOS/platform credentials; map provider IDs to internal player IDs; account linking and recovery policy.
- Player Policy: global sanctions, account status, build/platform eligibility.
- Party: optional party state. Prefer Steam/EOS invitations/social features where possible; our backend stores only game-specific party state that provider services do not cover.
- Matchmaking: queue admission, mode rules, party constraints, region/latency selection, fairness and timeout policy.
- Match Coordinator: state machine for forming a match, requesting capacity, assigning players, handling failure/retry/cancel.
- Server Allocator interface: allocate, get status, release and reconcile. Implementations may later target a managed hosting API or Agones. No provider selected yet.
- Join Authorization: short-lived signed tickets, audience/server/match/player binding, replay prevention and revocation strategy.
- Community Directory: registration, heartbeat, validation, query/filter/sort, stale server handling and mobile directory API.
- Match Results: authenticated server result ingestion, idempotency, validation and canonical record updates.
- Admin: role-based access, audit logs, server moderation tools and global sanction management.
- Operations: health, metrics, logs, alerts, build compatibility and deployment status.

Initial data-store direction:
- Relational database (PostgreSQL is a candidate) for durable identity mappings, sanctions, match records, server ownership and audit.
- In-memory/queue technology only when justified by measured throughput or coordination requirements; Redis is a candidate, not a mandatory first dependency.
- Current file-backed JSON store remains suitable for early directory snapshots/self-hosted development, not a claim of production-grade multi-instance storage.

## 6. Lifecycle state machines

### Match lifecycle

Queued → Forming → CapacityRequested → ServerReady → PlayersJoining → InProgress → Completed → ResultsAccepted → Closed.

Failure paths:
- Forming or CapacityRequested → RetryableFailure → Queued or Cancelled.
- ServerReady or PlayersJoining → ServerLost → Reallocate or Cancelled.
- InProgress → ServerLost → Interrupted, subject to a separately defined result policy.

Transitions must be explicit and idempotent. Duplicate callbacks must not create duplicate matches, rewards or results.

### Dedicated-server lifecycle

Provisioning → Starting → Ready → Allocated → InMatch → Draining → ShuttingDown → Terminated.

Failure paths:
- Starting → Unhealthy → Terminated.
- Ready, Allocated or InMatch → Unhealthy → Quarantined → Terminated.

Backend must not issue player connection details until the server is healthy, running the expected build and bound to the intended match. Capacity is not released merely because one client disconnected.

## 7. Hosting and allocation strategy

### Current recommendation

Define an allocator abstraction now; do not deploy Kubernetes/Agones or commit to a hosting vendor yet.

- Community servers: owner-funded and owner-operated. The game provides a dedicated-server package, server authentication, documentation and directory registration.
- Official matchmaking: when funded, use a third-party on-demand/managed dedicated-server provider, or a self-managed cluster if operations justify it. Select by region coverage, UE Linux compatibility, UDP support, startup latency, billing granularity, autoscaling, observability, network protection and data-processing terms.
- Do not run a permanent idle fleet by default. Warm capacity may be introduced only if measured queue-start latency and budget justify it.
- Keep provider-specific APIs behind Server Allocator. Provider-specific identifiers must not leak into game protocol or player records.

### Agones assessment

Agones is an open-source Kubernetes-based dedicated-game-server orchestration system. It manages GameServer/Fleet lifecycle, health and allocation, and can run on cloud or on-premises Kubernetes. It is **not free hosting**: compute, networking, Kubernetes operations, monitoring and on-call remain somebody's responsibility.

Decision: **candidate for a later self-managed scale phase, not selected for the initial backend.** For a solo developer, operating Kubernetes before meaningful concurrent demand may add more operational burden than value.

### Avoid premature microservices

Start with a modular monolith, background worker and database. Split out queue, allocator or directory only when independent scaling, failure isolation or operational ownership provides a measured benefit.

## 8. Security requirements

- Never trust client-supplied player IDs, server addresses, region, match outcome, score, sanctions state or ownership claims.
- Validate provider tokens on backend; never embed Steam Publisher API keys, EOS client secrets or signing private keys in client builds or public repository.
- Server-to-backend authentication must use per-environment credentials with rotation/revocation; do not use one shared permanent secret in every public server binary.
- Join tickets should be short-lived and scoped to player + match + server + build, with replay protection and explicit expiry.
- Server registration must prevent spoofing: challenge/response, server credential, observed endpoint validation, heartbeat expiry, rate limits and abuse controls.
- Server result submission must be authenticated, bound to allocated server and match, idempotent and validated against match lifecycle.
- Community server local bans and developer global sanctions are separate scopes. Global sanctions are checked by official services; community server owners retain local moderation authority subject to game rules.
- Apply rate limits, request-size limits, schema validation, TLS for control-plane APIs, secret rotation, audit logging, backups and least privilege.
- Network-layer DDoS protection and relay behavior depend on selected provider and deployment; do not claim Steam/EOS automatically protects every arbitrary UDP server.

## 9. Cross-platform transport

- Keep Unreal game protocol and authoritative simulation common across Windows, Android and iOS.
- Use standard IP/UDP as the baseline until a specific relay/transport is verified for all target platforms and UE 5.8.
- Steam Networking Sockets / SDR may be valuable for Steam PC. Non-Steam/mobile access is conditional and must be confirmed with Valve; do not assume SDR can be used by all mobile clients.
- EOS P2P is not a substitute for dedicated-server hosting. Do not adopt P2P as match authority because the project requires dedicated servers.
- Any provider-specific transport adapter must preserve the same server-side admission, identity binding and anti-replay checks.

## 10. Observability and recovery

Every match/server should have stable correlation IDs:
- PlayerId (internal opaque ID)
- PartyId
- QueueTicketId
- MatchId
- AllocationId
- ServerInstanceId
- BuildId
- RegionId

Minimum operational events:
- auth accepted/rejected (never log raw tokens);
- queue entered/left and reason;
- match formed/cancelled;
- allocation requested/ready/failed/released;
- player join accepted/rejected with safe reason code;
- server heartbeat and health transitions;
- match started/ended/interrupted;
- result accepted/rejected;
- sanctions/admin actions.

Recovery rules:
- Backend restart must not silently lose active allocations or award duplicate results.
- Worker operations use idempotency keys and persisted state.
- Lost heartbeat moves a server to suspect/unhealthy; it must not be advertised as available.
- Last-known-good directory snapshots may remain readable during provider refresh failure, with stale status visible.
- Define backup/restore and incident procedures before public launch.

## 11. Implemented vs not implemented

**Existing repository implementation (read from current README):**
- Steam server-list HTTP adapter with backend-only key handling.
- Provider-neutral normalized directory contracts and validation.
- Refresh service with deduplication, last-known-good behavior and explicit empty-list confirmation.
- Sequential refresh loop with backoff and shutdown.
- File-backed JSON snapshot store and read-only HTTP directory handler.
- TypeScript CI and tests for the listed modules.

**Not implemented or not verified:**
- Real Valve response normalizer based on an authorized production fixture.
- Public HTTP listener, production deployment, hosting vendor or database.
- User authentication, account linking, parties, queue or match coordinator.
- Server allocator, managed fleet, Agones, server registration/heartbeat and server-to-backend credentials.
- Join tickets, dedicated-server admission integration, match results and admin panel.
- EOS integration, Steam client SDK integration, SDR integration or mobile provider integration.
- UE 5.8 Dedicated Server build, Linux packaging, Windows/Android/iOS end-to-end networking or performance tests.

## 12. Open decisions — do not silently assume

1. **Official match capacity funding:** who pays for each official match server and network egress? The requirement is no personal always-on server bill, but official matchmaking still requires funded compute.
2. **Hosting provider:** compare on-demand providers only when launch region, expected player count, server process resource profile and budget are known.
3. **Matchmaking provider split:** decide later whether EOS Sessions is used as a session directory/handshake alongside our game-specific queue, or whether backend allocation registry is sufficient.
4. **Identity model:** define internal account ID and linking rules before production; do not assume Steam OpenID alone is sufficient for mobile identity or proof of purchase.
5. **Community browser policy:** determine whether Steam browser is the primary PC entry point and backend directory is cross-platform/mobile source, or whether both clients use our directory.
6. **Regions and latency policy:** define actual launch regions and acceptable ping only after target audience and provider availability are known.
7. **Privacy and retention:** define minimal personal data, telemetry retention, account deletion and regional legal requirements before launch.

## 13. Official references

- Unreal Dedicated Servers: https://dev.epicgames.com/documentation/en-us/unreal-engine/setting-up-dedicated-servers-in-unreal-engine
- EOS Lobbies and Sessions: https://dev.epicgames.com/docs/epic-online-services/multiplayer/lobbies-and-sessions/lobbies-and-sessions-introduction
- EOS Sessions interface: https://dev.epicgames.com/docs/epic-online-services/multiplayer/lobbies-and-sessions/sessions-interface/sessions-intro
- Steam Datagram Relay: https://partner.steamgames.com/doc/features/multiplayer/steamdatagramrelay
- Agones overview: https://agones.dev/site/docs/overview/
- Agones GameServer lifecycle: https://agones.dev/site/docs/reference/gameserver/

**Compatibility note:** current Epic pages surfaced during research include UE 5.9 documentation, not proof that a setup is supported unchanged by UE 5.8. Actual engine integration must be verified against the project's UE 5.8 build and matching SDK/plugin versions.

---
**Document status:** architecture proposal only. No deployment, provider account approval, integration, cost quote, or UE runtime test is claimed.
