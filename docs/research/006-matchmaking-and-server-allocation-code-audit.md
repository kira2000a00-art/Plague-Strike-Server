# Research 006 — Matchmaking and Dedicated Server Allocation: reusable code audit

**Date:** 2026-12-15  
**Status:** research only; no provider or hosting contract selected  
**Scope:** official matchmaking, regional selection, party/ticket flow, dedicated-server allocation, secure player handoff. Community server discovery remains a separate path.

## Non-negotiable selection rule

Do not write a subsystem from scratch until we have searched for:
1. a provider capability already included in Steam/EOS;
2. a maintained open-source project with a compatible license;
3. a complete reference implementation that can be adapted;
4. a smaller library/plugin that solves the missing part.

A repository is not automatically production-ready because it is public or has a working demo. Every candidate must pass license, maintenance, security, UE 5.8, Linux Dedicated Server, platform, and operational-cost checks.

## Match lifecycle we need

1. Client authenticates with the platform/provider. Backend verifies the credential; client never receives backend secrets.
2. Client submits a matchmaking ticket: playlist/mode, party ID, player IDs, build/content version, region latency measurements, and permitted skill/quality constraints.
3. Backend validates party membership and creates one server-side ticket for the party. Repeated requests are idempotent; cancellation and timeout are explicit states.
4. Matchmaker groups compatible tickets. Region choice uses measured client-to-region latency and capacity, not the player's declared country alone.
5. Director asks the allocator for one compatible, healthy, unallocated Dedicated Server in the selected region.
6. Allocator atomically reserves the instance. A reservation has a short expiry and a unique match ID.
7. Backend issues each player a short-lived, single-use join credential bound to match ID, player identity, server ID, and expiry. Do not expose a permanent server password or trust an IP address supplied by the client.
8. Server validates the credential with a trusted backend/provider path, checks that the player is expected and the reservation is valid, then admits the player.
9. Match server reports readiness, player joins/leaves, final result, and shutdown/empty state. Backend verifies server identity and deduplicates result submissions.
10. On timeout/failure: release reservation, requeue or fail the ticket under explicit rules; never leave a ticket assigned to a dead server indefinitely.

## Candidate audit

### A. Open Match — matchmaking framework
- Repository: https://github.com/googleforgames/open-match
- License: Apache-2.0 (repository LICENSE; verify exact revision before adoption).
- What it provides: ticket and match-making framework, Match Functions, Director integration points, extensible matching logic.
- What it does NOT provide by itself: our game-specific identity/account system, party UX/lifecycle, a running Unreal Dedicated Server fleet, hosting capacity, or the complete secure join-token protocol.
- UE 5.8 integration: backend-side framework; no native UE plugin is required for clients if our backend exposes a stable API.
- Operational cost: software is open source, but production deployment and compute/operations are not free.
- Verdict: strong candidate only if our matching requirements outgrow a small in-house module. Do not deploy it merely because it scales.

### B. Agones — Dedicated Server lifecycle and allocation
- Repository: https://github.com/agones-dev/agones
- License: Apache-2.0.
- What it provides: GameServer/Fleet lifecycle, health/readiness, allocation API, autoscaling hooks, Kubernetes integration.
- What it does NOT provide: player matchmaking rules, platform authentication, a cloud fleet paid by Google, or game-specific player admission security.
- UE 5.8 integration: game server process/container must implement Agones SDK lifecycle/health/ready/shutdown contract; validate Linux server packaging and UDP port allocation in a prototype.
- Operational cost: Agones software is open source; Kubernetes nodes, bandwidth, storage, and operations cost money.
- Verdict: credible future allocator if/when container orchestration is justified. Not the default first deployment because Kubernetes adds substantial operational complexity and cost.

### C. Open Match + Agones example integration
- Example: https://github.com/Octops/agones-discover-openmatch
- Demonstrates tickets/matching based on latency, skill, region and capacity, followed by GameServer discovery/allocation.
- Value: useful end-to-end reference for the boundary between match formation and server allocation.
- Limitations: example/tutorial, not a drop-in Plague-Strike backend; adapt and audit code, versions, security, and license before reuse.
- Verdict: study its flow and contracts; do not copy blindly.

### D. Google for Games global multiplayer demo
- Repository: https://github.com/googleforgames/global-multiplayer-demo
- Demonstrates Unreal Engine 5 client/server, frontend, regional ping discovery, Open Match Match Function/Director, Agones allocation and cloud deployment configuration.
- Value: one of the closest full-stack reference architectures for regional matchmaking + dedicated server allocation in an Unreal game.
- Limitations: built around Google Cloud/GKE and associated services; not a zero-cost hosting solution. Treat cloud-specific deployment as a reference, not a required dependency.
- Verdict: high-value architecture/code reference. Extract provider-neutral contracts and flow; avoid adopting its cloud bill or full stack without a cost decision.

### E. Edgegap Lyra UE 5.8 sample
- Repository: https://github.com/edgegap/game-sample-unreal-engine-lyra
- Demonstrates UE 5.8 Lyra + EOS sessions/account login + Edgegap matchmaker + on-demand Dedicated Server deployment.
- Value: concrete UE 5.8 reference for the client → matchmaker → server → EOS session handoff.
- Limitations: explicitly tied to Edgegap's service and deployment model; not a provider-neutral self-hosted matchmaker. The repository says empty deployments stop, but this does not establish zero cost for all service usage.
- Verdict: study its UE/EOS integration and lifecycle; keep Edgegap as a provider option, not a chosen dependency.

### F. Nakama — broader game backend
- Repository: https://github.com/heroiclabs/nakama
- License and edition/features must be checked against the exact version and current licensing before commercial adoption.
- Provides broader backend capabilities including parties, matchmaking, storage and realtime features.
- Risk: overlaps with our existing backend responsibilities and may introduce another identity/session/data model.
- Verdict: compare only if we decide to replace or consolidate backend modules. Do not add it alongside every other service by default.

### G. Steam / EOS / Unreal built-ins
- Unreal's Steam integration exposes Steam matchmaking/session and GameServer interfaces, but the engine documentation distinguishes lobby/session discovery from dedicated-server processes.
- EOS Sessions are relevant to dedicated-server session discovery/registration; EOS Lobbies are not a substitute for the dedicated-server process allocator.
- Unreal Online Subsystem provides interfaces, not a universal game-specific matchmaking algorithm or hosting fleet.
- References:
  - UE 5.8 Steam Sockets: https://dev.epicgames.com/documentation/en-us/unreal-engine/using-steam-sockets-in-unreal-engine
  - UE Steam Online Subsystem overview: https://dev.epicgames.com/documentation/en-us/unreal-engine/online-subsystem-steam-interface-in-unreal-engine
  - UE 5.8 StartMatchmaking API: https://dev.epicgames.com/documentation/en-us/unreal-engine/API/Plugins/OnlineSubsystem/IOnlineSession/StartMatchmaking
  - EOS/UE 5.8 example: https://github.com/EOS-Getting-Started/OnlineSubsystemEOS

## Preliminary architecture recommendation — not a final vendor decision

Keep a provider-neutral contract in our backend:

- **Matchmaking API / Ticket Service:** ticket create, status, cancel; party-aware and idempotent.
- **Match Function:** mode/party/skill/latency/build compatibility rules.
- **Regional Latency Discovery:** clients measure approved region endpoints; backend validates and stores recent measurements.
- **Match Director:** asks for a match and orchestrates allocation/retry.
- **Allocator adapter:** interface that can later target (a) manually managed community/partner servers, (b) a simple self-managed pool, (c) Agones, or (d) a commercial provider such as Edgegap.
- **Join Credential Service:** short-lived, one-use, match-bound admission credential.
- **Dedicated Server Agent:** server registration, heartbeat, readiness, match lifecycle and authenticated result reporting.

Start with a modular backend and a small allocator adapter. Keep Open Match and Agones behind interfaces; do not introduce Kubernetes or a paid fleet before measured need and a cost model. This is an architectural direction, not implemented code.

## Current Plague-Strike backend progress (2026-12-15)

The backend now has a provider-neutral PostgreSQL allocation primitive and private HMAC-protected control-plane route:

- `PostgresMatchAllocationStore.allocateMatch` selects a fresh ready server by region/build and atomically allocates an already-formed roster to that one server.
- Concurrent selection uses row locks and `SKIP LOCKED`; exact retries are idempotent only when roster, request IDs, expiry and server heartbeat still match.
- `POST /internal/matches/allocate` is restricted to the configured matchmaker HMAC principal with `match:allocate`.
- This does not implement matchmaking tickets, party membership verification, skill/playlist/latency scoring, provider provisioning, or UE client travel. No hosting provider has been selected.

Architecture records: `docs/architecture/029-atomic-server-bound-player-allocation.md` and `docs/architecture/030-internal-match-allocation-endpoint.md`.

## Decisions deliberately NOT made

- No cloud vendor selected.
- No paid hosting selected.
- No Kubernetes/Agones deployment approved.
- No Open Match deployment approved.
- No EOS or Steam service assumed to provide game-server compute.
- No player-hosted listen-server/P2P fallback introduced.
- No claim that UE 5.8 client/server integration has been compiled or tested.

## Required prototype gates when a PC/UE build environment is available

1. UE 5.8 Linux Dedicated Server build and container startup.
2. Client latency measurements across at least two regions.
3. Ticket create/cancel/timeout/reconnect behavior.
4. Two parties matched without splitting party membership.
5. Atomic server allocation under concurrent requests.
6. Expired/replayed/wrong-player/wrong-match join credential rejection.
7. Server crash after allocation and before/after player admission.
8. Result authentication, deduplication and persistence.
9. Mobile (Android/iOS) authentication and connection path tested separately; do not infer support from Windows success.

## Verification labels

- **Source located:** repository or official documentation exists.
- **Documented:** capability described by its maintainers.
- **License checked:** only when exact LICENSE file/revision is inspected.
- **UE 5.8 tested:** only after an actual build/run on UE 5.8.
- **Production-ready:** never inferred from a demo; requires operational/security/load testing.
