# Research 010 — Steamworks-first backend scope audit

**Date:** 2026-12-15  
**Status:** repository audit and architecture recommendation; no runtime integration or provider approval is claimed.  
**Audited base:** main at `a246743d35d1a2980082606da75fc362c0bdba3b`.

## Executive decision

Do not continue expanding a custom matchmaking/server-control plane until a UE 5.8 prototype compares Steamworks-native dedicated-server discovery/authentication/session APIs against the exact game requirements.

Steamworks is the default provider for the Windows/Steam release. Use Steam APIs for capabilities they already provide. Keep our backend only for game-specific authority that Steam does not provide: cross-platform identity mapping if required, global PSZ sanctions, custom ranked/queue policy if Steam's lobby/session facilities do not meet it, canonical progression/results, and secure orchestration only if we choose to operate or contract a managed server fleet.

Steamworks does not rent or operate our dedicated-server compute. Valve documents that the developer or community hosts the dedicated servers. Steam lobbies are a grouping/discovery mechanism, not the authoritative game simulation or a general-purpose server fleet allocator.

## Product constraints that drive this decision

- No player-hosted/listen-server fallback for official competitive matches.
- Official matches use Unreal Dedicated Server authority.
- PC, Android and iOS are intended targets; Steam identity is the preferred PC identity, while a viable cross-platform identity path remains to be proven.
- Avoid a developer-funded always-on fleet. Official dedicated-server compute still needs a funded hosting arrangement when official matchmaking launches.
- Community servers remain independently hosted and locally moderated; global PSZ sanctions remain a separate developer-controlled scope.

## Provider capabilities confirmed from official documentation

### Steamworks

- Steam Game Servers API supports dedicated game servers and the Steam unified server browser. Valve says developers can host servers themselves or allow the community to host them.
- Steam matchmaking/lobbies support creating, searching, joining, metadata and invites. Valve describes the usual lobby flow as grouping players, then having them join a game server or a nominated host. This does not satisfy our no-player-host requirement by itself.
- Unreal's Steam Online Subsystem exposes Steam matchmaking/lobby and GameServer interfaces and Steam authentication hooks. Dedicated servers are separate server binaries.
- Steam Networking / SDR is a candidate transport/relay for Steam-distributed clients; do not assume non-Steam mobile access without Valve eligibility/approval and an UE 5.8 platform test.
- Steam does not provide our game-specific global sanction database, authoritative Unreal simulation, canonical cross-platform progression database, or a rented/managed compute fleet.

### EOS

EOS is not automatically required just because Android/iOS are targets. It is a possible cross-platform provider for selected services (Connect, Sessions, Voice, etc.), each to be evaluated separately. EOS does not host Unreal Dedicated Server compute. Do not duplicate Steam friends/lobbies/achievements on PC without a demonstrated cross-platform requirement.

### Unreal Online Subsystem

The OSS is an interface layer, not a complete matchmaking algorithm. Epic's documentation explicitly says the base session interface supplies building blocks and that specific matchmaking behavior depends on the platform implementation. The Steam implementation exposes Steam services, but UE documentation currently surfaced during this audit is for 5.9; it is not proof of unchanged UE 5.8 compatibility. Verify against the exact UE 5.8 source/plugins and target builds.

## Current repository inventory and decision

| Existing component | Current purpose | Audit decision |
|---|---|---|
| `src/steam-client.ts`, `src/refresh-service.ts`, `src/refresh-loop.ts`, `src/directory.ts` | Steam server-list adapter, normalized community directory, refresh and filtering | **Keep only for cross-platform/mobile directory needs or a custom web directory.** On Steam PC, prefer native Steam server browser/query APIs unless product UX requires a unified custom browser. The Steam response mapper is explicitly incomplete pending a real authorized fixture. |
| `src/file-store.ts`, `src/http-handler.ts` | Local snapshot storage and read-only directory HTTP | **Keep as a lightweight prototype/fallback**, not as a mandatory production service. Reassess if PC uses native browser and mobile needs a directory API. |
| `src/steam-ticket-verifier.ts`, Steam auth HTTP flow, Steam account store | Backend verifies a Steam Web API ticket and maps SteamID to PSZ account | **Conditional / likely simplify for Steam-only PC.** UE SteamAuth/GameServer authentication may cover Steam player authentication at the dedicated-server boundary. Keep a backend verifier only if it is needed for cross-platform account linking, browser/native login, entitlement checks or backend-owned identity. Compare exact ticket types and flows; do not assume the Web API ticket and game-server auth ticket are interchangeable. |
| Canonical PSZ accounts, provider identity mapping and account linking | One internal identity across providers/platforms | **Keep only if cross-platform progression/account linking is a launch requirement.** If PC-only Steam identity is sufficient for first release, defer the wider account system rather than shipping an unnecessary second account layer. |
| Opaque PSZ sessions, token rotation, cookie/CSRF/session HTTP stack | Custom first-party web/native sessions | **Defer or reduce to web/admin/API needs.** A Steam game client should not need a parallel PSZ login session merely to play if Steam auth can establish the player. Admin website sessions are a separate requirement. |
| `src/service-request-auth.ts`, nonce replay store | Backend-to-backend request authentication | **Keep if custom backend/server control-plane calls remain.** Prefer provider/server SDK auth where it covers the same boundary; never ship a permanent shared backend secret in a public server binary. |
| `src/admission.ts`, `src/jose-admission.ts`, PostgreSQL admission store and reservation issuer | Game-specific, match/player/server-bound single-use join grants | **Conditional.** Steam authentication proves a Steam identity; it does not necessarily prove that this player is authorized for this exact PSZ match. Keep a game-specific roster/admission check for ranked/official matches if Steam's server auth alone cannot express that rule. Avoid maintaining a second cryptographic grant protocol if the selected hosting/matchmaking provider already supplies an equivalent secure, server-bound join ticket and our requirements are met. |
| `src/postgres-match-allocation-store.ts`, reservation gateway | Persists trusted match allocations and issues admission reservations | **Do not expand yet.** Needed only if our backend is the match coordinator/allocator or must enforce PSZ-specific roster state. Not a Steam replacement by default. |
| `src/dedicated-server-registry.ts`, migration 014, architecture 026 | Registry for official dedicated server instances and heartbeat state | **Implemented but not yet wired to HTTP/UE. Defer operational use.** Redundant if a selected managed hosting provider/Agones is the authoritative lifecycle registry and allocator. Useful only for a simple self-managed fleet or provider-neutral control plane where we own provisioning/health/capacity state. Do not build a second heartbeat path on top of a provider's own agent/API without a concrete gap. |
| PostgreSQL migrations, maintenance, backup/restore drill, readiness | Durability and operational foundations for our custom backend | **Keep only for backend modules we retain.** The CI backup/restore drill is not a production backup service. If the backend is reduced, remove unused schema/modules in a planned migration; do not delete historical migrations casually. |
| CORS, trusted proxy identity, API process bootstrap | Secure hosting of custom HTTP API | **Keep if custom API remains deployed.** Not required merely to use Steamworks client APIs. |

## Key distinction: community server browser vs official match allocator

These are different products:

1. **Community browser:** lists independently hosted servers. Steam already has a native PC server browser and query API. A custom backend directory is justified mainly for mobile clients, cross-platform discovery, custom web UI or additional metadata that Steam's browser does not expose.
2. **Official matchmaking:** groups players, chooses a region and obtains a healthy dedicated-server process. Steam lobbies can group players and Steam Game Servers APIs can register/discover servers, but they do not provide a general-purpose rented compute fleet or guarantee our game-specific queue, party, skill, latency, sanction and recovery policy.
3. **Hosting lifecycle:** somebody must provision, start, monitor, allocate and stop the Unreal server process. Steam does not do this compute orchestration for us. A managed provider or Agones may supply it; if so, our own registry/heartbeat may be unnecessary.

## Recommended minimal architecture

### Steam PC first

- Steamworks identity, friends/invites and platform UI.
- Steam Game Servers API / native Steam server browser for community servers where it meets UX needs.
- Steam server authentication / SteamAuth integration for Steam player validation, after a UE 5.8 prototype.
- Steam Networking / SDR only after transport and eligibility tests.
- Unreal Dedicated Server remains authoritative.
- Add custom PSZ backend endpoints only for global sanctions, canonical competitive results/progression, PSZ-specific ranked rules, or server orchestration not covered by a chosen provider.

### Cross-platform release

- Decide whether the game requires one PSZ account and shared progression across PC/mobile.
- If yes, retain a minimal canonical account mapping and use an approved mobile identity provider flow (EOS Connect or another verified provider); Steam remains the PC identity provider.
- Do not assume Steam OpenID proves mobile entitlement or grants mobile access.
- Confirm SDR access for non-Steam mobile clients with Valve; until then, preserve a tested standard UDP or approved cross-platform transport path.
- Do not introduce EOS for every feature by default. Select each EOS service only when it closes a verified cross-platform gap.

### Official dedicated hosting

Choose one lifecycle owner before implementing more code:
- managed provider with on-demand UE dedicated-server allocation; or
- self-managed fleet (potentially Agones/Kubernetes later); or
- small manually provisioned partner fleet for an initial limited test.

The chosen owner must be authoritative for process lifecycle, health, capacity, allocation and termination. Our backend should integrate through one adapter, not duplicate the same state in several systems.

## Immediate stop/go decisions

1. **Stop:** no more custom matchmaking queue, director, allocator, heartbeat HTTP routes or server agent until the UE 5.8 Steam/hosting prototype establishes a real gap.
2. **Keep:** current code in Git history; do not delete or rewrite it based on documentation alone.
3. **Defer:** operational use of official registry/heartbeat (migration 014 and its domain module). It is not connected to an HTTP route, scheduler, hosting provider or UE server process.
4. **Prototype first:** UE 5.8 Linux Dedicated Server + Steam GameServer registration/auth + client search/join; measure whether the native Steam flow can support the intended official dedicated match without player-hosted listen servers.
5. **Then compare hosting:** Edgegap or another managed provider versus self-managed/Agones, using actual UE 5.8 build size, startup time, region, UDP, pricing and billing granularity. No provider is selected in this audit.
6. **Then decide backend scope:** retain only the modules required by the chosen path. Do not run both Steam/EOS matchmaking and a duplicate custom matchmaker unless there is a documented responsibility split.

## Important caveats

- The repository contains backend code and CI tests, not a running game service. No Steam AppID, Publisher API key, EOS deployment, production database, hosting account, UE 5.8 client/server build or live provider integration is configured.
- Existing tests use mocks and/or disposable PostgreSQL 16 CI. Passing CI does not prove live Steam authentication, SDR, UE 5.8 integration, production hosting or mobile compatibility.
- The current official dedicated-server registry (migration 014) is a data model/domain component only; it does not provision processes, expose heartbeat HTTP endpoints, or allocate matches.
- Do not describe Steam lobbies as dedicated server hosting or as a guarantee of a dedicated authoritative server.
- Do not describe Steam server browser as matchmaking fleet management.
- All compatibility claims for UE must be tested on the project's pinned UE 5.8, not inferred from current UE 5.9 documentation.

## Official references reviewed

- Valve — Steam Game Servers: https://partner.steamgames.com/doc/features/multiplayer/game_servers
- Valve — Steam Matchmaking & Lobbies: https://partner.steamgames.com/doc/features/multiplayer/matchmaking
- Valve — Steam Datagram Relay: https://partner.steamgames.com/doc/features/multiplayer/steamdatagramrelay
- Valve — Steam User Authentication and Ownership: https://partner.steamgames.com/doc/features/auth
- Epic — Online Subsystem Steam Interface: https://dev.epicgames.com/documentation/en-us/unreal-engine/online-subsystem-steam-interface-in-unreal-engine
- Epic — Online Subsystem Session Interface: https://dev.epicgames.com/documentation/en-us/unreal-engine/online-subsystem-session-interface-in-unreal-engine

**Document status:** research and implementation-scope recommendation only. It does not authorize removal of code or claim that any Steam/EOS/UE integration has been tested.


## Hosting comparison — researched 2026-12-15

### Option 1: Edgegap managed on-demand hosting

**What it removes from our operations**
- We do not operate Kubernetes control planes or game-server nodes for the on-demand Edge Cloud path.
- Edgegap accepts a Linux game-server container, starts an instance for a deployment, supplies an externally reachable host/port, and supports a lifecycle in which the game server can terminate its own deployment.
- Edgegap's hosted Matchmaker is optional. Their own guide explicitly supports using an existing backend / Steam Lobby flow to call the deployment API instead.
- Edgegap advertises 615+ Edge Cloud locations and on-demand deployments. Treat the count and performance figures as vendor claims, not independently measured guarantees for our UE server.

**Published list pricing observed on 2026-12-15 (USD; verify again before purchase)**
- Free trial: $0, no credit card, 1.5 vCPU available, 1 app / 2 versions, usage caps. Trial capacity is not a production budget.
- Edge Cloud: $0.00115 per vCPU-minute, plus $0.10 per GB monthly egress. No active deployments means no game-server compute charge under the published model; a payment card is required for paid usage.
- Private Fleet: $280 per host/month with 12-month term, or $350 month-to-month. A host lists 16 vCPU total / 14.7 usable and 6 TB egress included. This is reserved capacity, so it is a recurring commitment and is not aligned with the current no-fixed-server-bill preference unless sustained usage later justifies it.
- Separate managed Matchmaking / Server Browser cluster tiers: Hobbyist $0.0312/hour (vendor estimate about $22/month at continuous use); Studio $0.146/hour (about $105/month); Enterprise $0.548/hour (about $395/month). This is a separate service charge, not included in the per-minute game-server compute price. We do not need to buy it if we keep our own queue or use another matchmaker.
- Edgegap's public calculator says estimates depend on actual vCPU, players per match, egress, peak/low-tide CCU and fleet ratio; its simplified estimate may differ by about ±3% from its full spreadsheet model. Real usage still requires UE profiling and traffic measurements.

**Transparent unit-cost examples (compute only; exclude egress, taxes, minimums, backend, matchmaking, and any extra services)**
- 1 vCPU server for 60 minutes: 1 × 60 × $0.00115 = **$0.069**.
- 2 vCPU server for 60 minutes: 2 × 60 × $0.00115 = **$0.138**.
- 2 vCPU server for 90 minutes: 2 × 90 × $0.00115 = **$0.207**.
- 100 matches/month × 2 vCPU × 60 minutes: 100 × 2 × 60 × $0.00115 = **$13.80/month** compute.
- 1,000 such matches/month: **$138/month** compute.
These are arithmetic illustrations, not a forecast for Plague-Strike Zombie. We do not yet know actual UE 5.8 server vCPU consumption, match length, player count, bandwidth/egress or regional demand. The 0.25–4 vCPU deployment range advertised by Edgegap must be checked against our actual server profile and current plan limits.

**Risks / validation gates**
- Vendor dependency, service availability, actual region coverage/latency from our target player locations, UDP behavior, DDoS terms, deployment limits, startup time under load, container image limits, logs/metrics export, billing alerts and termination behavior all need a prototype and contract review.
- A vendor's statement that a container can start quickly is not a measured cold-start result for our UE 5.8 server build.
- Confirm the exact Edgegap UE integration/version and Linux server requirements. Do not add an SDK or plugin until the pinned UE 5.8 compatibility is verified.
- Ensure Edgegap API credentials remain backend-only. The game client must never receive deployment API credentials. If using Edgegap's hosted Matchmaker, review its client token model and trust boundary before adopting it.

### Option 2: Self-managed Agones on Kubernetes

**What it provides**
- Agones is an open-source game-server hosting/orchestration system built on Kubernetes.
- It manages GameServer/Fleet lifecycle, health/readiness, allocation and autoscaling integration. GameServerAllocation atomically selects a matching GameServer and changes it to Allocated.
- It is a lifecycle/orchestration component, not a free hosting provider, not a player matchmaking algorithm, and not a cloud compute grant.

**Cost model**
- Agones software is open source; Kubernetes compute and operations are not free.
- Budget must include worker-node compute (including warm capacity), Kubernetes control plane if charged by the provider, persistent disks, public IP/load-balancer/networking, bandwidth/egress, image registry/storage, logs/metrics, backups, DDoS protection, monitoring, upgrades, security patching and engineering/on-call time.
- There is no honest single monthly Agones price without selecting a cloud/region, node type/count, warm spare policy, network pattern and measured UE server density. Do not compare "free Agones" against Edgegap's all-in managed service price.
- A self-managed cluster can become cheaper at sustained high utilization or when we already operate Kubernetes, but that break-even point is unknown until we benchmark our actual dedicated server and traffic.

**Operational risks**
- We would own Kubernetes upgrades, node failures, cluster networking, autoscaling delays, capacity buffers, security, observability, incident response and regional redundancy.
- Agones allocation is useful only after GameServer processes have been provisioned and are healthy; it does not create physical compute from nothing.
- Agones has more control and portability but materially more operational work than a managed on-demand provider.

### Direct comparison for this project

| Criterion | Edgegap on-demand | Self-managed Agones |
|---|---|---|
| Upfront infrastructure work | Lower; containerize and integrate API/SDK | High; Kubernetes + Agones + cloud networking |
| Idle game-server compute | Published Edge Cloud model says no active deployment = no compute charge | Usually pay for warm nodes/capacity even when match servers are idle |
| Match allocation | Optional hosted Matchmaker or our own backend | Agones allocation API; our matchmaker remains separate |
| Lifecycle/health | Managed by provider platform | Agones + our cluster operations |
| Control / portability | Provider-specific deployment API and platform | Greater infrastructure control; Kubernetes dependency |
| Fixed monthly bill | Can avoid reserved fleet and optional Matchmaker; egress still billed | Cloud baseline and operational overhead generally remain |
| Operational burden | Lower, but vendor dependency and service limits | Much higher; we own production operations |
| Best fit | First playable prototype / early low and variable traffic | Later stage with stable demand, DevOps capacity and proven cost advantage |

### Provisional recommendation (not vendor selection)

For the first real UE 5.8 Linux Dedicated Server prototype, **test Edgegap's free trial/on-demand path first**, while retaining Steamworks for Steam identity, friends/lobbies and platform integration. Keep our own matchmaking logic only if it provides required PSZ-specific party/ranked/sanction rules; call Edgegap deployment API from a trusted backend service, not from the client. Do not purchase the managed Matchmaker tier unless the prototype proves we need it.

Do not deploy Agones now. Revisit Agones only after real production-like measurements show that sustained server utilization makes self-managed capacity cheaper enough to pay for Kubernetes operations, or when we have the staff/automation to operate it safely.

This is a prototype-first recommendation, not a final vendor commitment. We have not created an Edgegap account, accepted terms, entered payment details, deployed a container, measured UE server performance or tested real client connectivity.

## Concrete prototype plan — no paid commitment

1. Build the project's pinned UE 5.8 Linux Dedicated Server target once a development PC/build environment is available.
2. Containerize the server and run it locally with the required UDP port, environment configuration, graceful SIGTERM handling and clean match shutdown.
3. Deploy one test instance through Edgegap's free trial, in a region chosen by measured client latency (not assumed geography).
4. Connect two test clients; validate server-authoritative gameplay, UDP path, external port mapping, join/reconnect behavior, logs and shutdown.
5. Measure server CPU/RAM, image size, cold-start distribution, match duration, network egress and cost per match. Repeat under concurrent deployments and failure cases.
6. Keep matchmaking/party logic outside Edgegap initially; have our backend call the provider deployment API with server-only credentials. Validate allocation idempotency, timeouts, duplicate requests, deployment failure and cleanup.
7. Compare the measured monthly workload against a real cloud quote for Agones including idle/warm nodes, control plane, networking, egress, observability and engineering time.
8. Only then approve a provider, update the architecture decision record and implement the minimum integration adapter.

## Additional provider references

- Edgegap pricing: https://edgegap.com/resources/pricing
- Edgegap usage calculator and assumptions: https://edgegap.com/resources/pricing/calculator
- Edgegap Unreal integration: https://edgegap.com/integration/unreal-engine
- Edgegap custom-engine container / deployment API and optional Matchmaker: https://edgegap.com/integration/custom-engine
- Agones overview: https://agones.dev/site/docs/overview/
- Agones GameServerAllocation: https://agones.dev/site/docs/reference/gameserverallocation/

**Pricing snapshot note:** public prices are dynamic and may change. All figures above were read on 2026-12-15; re-check the vendor's pricing page and written quote before any spending decision.
