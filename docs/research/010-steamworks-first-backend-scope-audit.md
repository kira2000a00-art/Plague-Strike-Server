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


## Cross-platform PC / Android / iOS findings — researched 2026-12-15

### Confirmed platform facts

- UE 5.8 exposes an Online Subsystem EOS plugin in its plugin/API documentation. The EOS SDK itself has official Android and iOS integration guides. This establishes platform availability at SDK/plugin level, not a tested UE 5.8 shipping integration.
- Epic's EOS Game Services Connect flow supports external identity providers including Steam, Google and Apple. Epic states that players do not need an Epic Games account to use EOS Game Services. This can provide a shared EOS Product User ID (PUID) for linked identities across platforms.
- EOS multiplayer services are platform-agnostic by default; Epic describes Lobbies and Sessions as cross-platform services.
- Epic specifically states that games using dedicated servers must use EOS Sessions; dedicated servers cannot use EOS Lobbies. Lobbies may still be useful for pre-match party/group UX, while the actual dedicated match uses a Session.
- EOS Social Overlay is not available on Android or iOS. The game must supply its own mobile friends/party/invite UI and call the relevant EOS SDK APIs.
- Unreal Steam Online Subsystem documentation lists Windows, macOS and Linux as supported platforms. UE 5.8 Steam Sockets documentation says builds outside those operating systems strip Steam Sockets and fall back to Unreal's standard network protocol. Therefore Steam Sockets must not be the only transport configured for Android/iOS clients.
- UE 5.8 Android requirements page lists Android 8+, 64-bit ARM devices, Android SDK target 35 (minimum compile target 34), NDK r27c and OpenJDK 21. The UE 5.8 iOS requirements page lists iOS/iPadOS 17+ SDK target and requires a compatible macOS/Xcode toolchain. These are toolchain/device baselines, not a promise that every phone will run the game at acceptable performance.

### Account model: important distinction

The user's preferred experience is one persistent Plague-Strike Zombie identity across Steam PC and mobile, without a separate Epic Games account requirement.

EOS Connect can link a Steam identity on PC with Google or Apple identity on mobile and resolve them to one EOS PUID, provided the title configures the identity providers and implements the account-linking flow correctly. This is a documented route to cross-platform progression and sessions.

However, this is **not the same as a Steam-only account on mobile**. Mobile users would authenticate with a supported mobile identity provider (for example Apple or Google), then link it to the same EOS game identity used by the Steam player. A pure Steam-only login experience on iOS/Android has not been proven by the sources reviewed here. Do not promise that Steamworks mobile authentication is available as it is on desktop. If the product requirement remains literally "Steam account only, no Apple/Google/EOS-linked identity", obtain Valve confirmation and prototype a supported mobile web/OpenID or other authorized flow before committing.

No Epic Games account is required for the EOS Game Services Connect route described by Epic; do not accidentally design this as mandatory Epic account registration.

### Matchmaking, parties and dedicated-server flow

Recommended responsibility split for a cross-platform release:

1. EOS Connect authenticates the platform identity and maps linked Steam / Google / Apple identities to the game's EOS PUID.
2. EOS Lobby can represent a cross-platform pre-match party if required. Because the Social Overlay is absent on mobile, implement the party UI in PSZ itself.
3. EOS Session represents the actual dedicated-server match. The dedicated server remains authoritative for gameplay. The Session should carry the server join information and match metadata required by the clients.
4. A dedicated hosting provider or our own control plane starts and allocates the server process. EOS Sessions do not provision cloud compute.
5. Our backend remains only where PSZ-specific authority is required: global sanctions, ranked queue/party policy if not covered by selected EOS services, account-link recovery/support, canonical records/progression if not delegated to EOS, and trusted hosting orchestration if we own that responsibility.

Do not use EOS P2P/listen-server functionality for official matches. The existence of EOS P2P does not change the product requirement for dedicated authoritative servers.

### Network transport decision

- Keep the standard Unreal IP/UDP Dedicated Server path as the cross-platform baseline candidate. It is not dependent on Steamworks being present on mobile.
- Steam PC may use Steam's platform services and may use Steam Sockets/SDR where appropriate, but this must not be assumed to work for mobile clients.
- EOS SDK includes cross-platform online services, but do not assume that configuring EOS Sessions automatically solves all dedicated-server transport, firewall, NAT, relay, or hosting concerns. Validate the exact client-to-server transport and public UDP path.
- Ask Valve whether the PSZ mobile clients can be eligible for Steam Datagram Relay using the required non-Steam access arrangement. Until written confirmation and a real test, treat this as unavailable for mobile.

### Mobile UX / platform caveats

- Since EOS Social Overlay is unavailable on Android/iOS, friend search, friend lists, invites, party membership, cross-platform join flows and relevant error states need an in-game UI.
- Do not duplicate Steam's native PC social UI unnecessarily. Use Steam's native UI on PC where it is reliable, and bridge to a common party/session model only where cross-platform parties require it.
- Epic's documentation notes platform-specific crossplay restrictions and requires the game/server to enforce compatibility at join time. PSZ must validate platform eligibility and crossplay preference server-side if we expose such settings.
- Voice chat must be evaluated separately; do not assume mobile EOS voice is fully production-ready merely because the SDK supports mobile. Test audio permissions, background/foreground transitions, Bluetooth routing, interruptions and device matrix.

### UE 5.8 mobile build constraints

- Android UE 5.8 toolchain baseline found in Epic documentation: Android 8+, 64-bit ARM; target SDK 35 recommended / SDK 34 minimum for compilation; NDK r27c; OpenJDK 21.0.3; Android Studio Koala 2024.1.2 Patch 1. Validate the exact toolchain bundled/recommended for the pinned UE 5.8 build before setup.
- iOS UE 5.8 requires a Mac and Xcode toolchain; the current requirements page lists iOS/iPadOS 17+ target SDK, macOS Sequoia 15.x, Xcode 26.1.1 and base SDK 26. This means the planned Windows development PC alone is not sufficient to produce the final iOS App Store build. A Mac build machine or suitable remote Mac build service will be required.
- Mobile quality must be profiled on physical low/mid/high tier devices. A successful package build does not prove acceptable FPS, thermals, battery use, memory stability or network behavior.

### Prototype gates before architecture is frozen

1. Confirm exact UE 5.8 plugin availability and buildability for OSS EOS / EOS SDK on Windows, Android and iOS. Record engine/plugin versions and any required source patches.
2. Build one small UE 5.8 test client for Windows and Android, plus iOS when a Mac build environment is available.
3. Implement EOS Connect login using Steam on Windows and Google/Apple on mobile; link both to the same EOS PUID and verify that the same test profile/progression is resolved on each device.
4. Test cross-platform party creation/invite/join using our own UI on mobile (no Social Overlay dependency).
5. Create an EOS Session for a Linux Dedicated Server and verify clients from all three platforms can discover/join the same authoritative match.
6. Validate standard UDP transport, firewall/NAT behavior, reconnect, packet loss and regional latency. Do not use player-hosted P2P as a fallback.
7. Test crossplay restrictions and server-side admission checks.
8. Test mobile voice separately; if unreliable or not needed at launch, ship text/ping party communication first rather than block crossplay on voice.
9. Only after these tests decide which Steam/EOS/native platform interfaces and custom backend modules remain.

### Current recommendation

For the intended PC + Android + iOS crossplay, EOS Connect + EOS Sessions is now a strong candidate for the shared cross-platform identity/session layer, while Steamworks remains the native PC platform integration. Use the standard Unreal UDP Dedicated Server path as the cross-platform transport baseline candidate. Keep the PSZ backend small and game-specific.

This recommendation is **not yet a final implementation decision**: UE 5.8 builds, identity linking, EOS Session-to-Dedicated-Server join, mobile performance and live cross-platform networking have not been tested. The exact Steam-only mobile login preference also remains unresolved; EOS Connect can share a linked Steam/Google/Apple identity but does not magically turn the mobile app into a Steamworks desktop client.

### Official references reviewed

- Epic — UE 5.8 OnlineSubsystemEOS API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineSubsystemEOS?application_version=5.8
- Epic — UE 5.8 Steam Sockets: https://dev.epicgames.com/documentation/unreal-engine/using-steam-sockets-in-unreal-engine
- Epic — UE 5.8 Android requirements (5.8 row): https://dev.epicgames.com/documentation/unreal-engine/android-development-requirements-for-unreal-engine
- Epic — UE 5.8 iOS requirements (current page identifies UE 5.8): https://dev.epicgames.com/documentation/unreal-engine/ios-ipados-and-tvos-development-requirements-for-unreal-engine
- Epic — EOS Identity Provider Management: https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/identity-provider-management
- Epic — EOS Overview / Connect / Game Services: https://dev.epicgames.com/docs/epic-online-services/eos-overview
- Epic — EOS Crossplay Introduction: https://dev.epicgames.com/docs/epic-online-services/accounts-and-social/crossplay/crossplay-introduction
- Epic — EOS Crossplay Restrictions / mobile overlay caveat: https://dev.epicgames.com/docs/epic-online-services/accounts-and-social/crossplay/crossplay-restrictions
- Epic — EOS Lobbies and Sessions; dedicated server uses Sessions: https://dev.epicgames.com/docs/epic-online-services/multiplayer/lobbies-and-sessions/lobbies-and-sessions-introduction
- Epic — EOS SDK for Android: https://dev.epicgames.com/docs/epic-online-services/platforms/android
- Epic — EOS SDK for iOS: https://dev.epicgames.com/docs/epic-online-services/platforms/i-os

**Cross-platform research status:** official documentation reviewed; no UE 5.8 multi-platform build, account-link test, mobile session test or dedicated-server crossplay test has been run.


### Additional Steam-only mobile login research — 2026-12-15

Valve documents Steam OpenID 2.0 for browser-based authentication. A mobile game can potentially open a system browser, send the player to Steam Community sign-in, receive the redirect on a PSZ-owned HTTPS callback and have the backend validate the OpenID response to obtain the SteamID. This is a plausible way to let a mobile user identify with the same Steam account without embedding the desktop Steamworks SDK in the mobile build.

Important boundaries:
- Valve documents this as browser-based third-party website authentication, not as a native Steamworks SDK for Android/iOS.
- OpenID returns a verified SteamID for the relying website. It is not the same credential as an in-game Steam session/auth ticket (GetAuthTicketForWebApi) and must not be treated as one.
- The mobile game would still need a secure PSZ backend session after the browser callback. The backend must validate OpenID server-side, bind the SteamID to the canonical PSZ identity, issue short-lived/rotatable game credentials, protect callback state/nonce against CSRF/replay, and never trust a SteamID supplied directly by the client.
- This browser flow does not by itself prove Steam AppID ownership or mobile entitlement. Valve documents separate ownership Web API checks for that purpose. Whether a mobile app should be allowed to use a Steam PC purchase as entitlement for the mobile store build is a separate product/store-policy decision.
- It has not been verified that a Steam OpenID result can be passed directly into EOS Connect as a Steam credential. Do not assume that it can. A server-side PSZ identity mapping may be needed, or a separate supported EOS identity-link flow.
- A native in-app webview vs system browser implementation, deep-link return, Steam Guard/2FA behavior, account switching and session revocation must be tested on physical Android/iOS devices.

### Apple App Store login policy risk

Apple App Review Guideline 4.8 says apps that use a third-party/social login service (examples include Google Sign-In and Facebook Login) to establish or authenticate the app's primary account must also offer an equivalent login service meeting Apple's privacy requirements. The guideline lists exceptions, including apps that exclusively use the developer's own account setup/sign-in system.

Therefore, using Steam OpenID as the primary iOS account login may trigger a requirement to provide an additional compliant login option (commonly Sign in with Apple). This is a policy risk to resolve before committing to a Steam-only iOS login design; the exact app flow should be reviewed against the then-current guideline and, if needed, confirmed with Apple. Do not promise App Store approval based on the OpenID technical possibility alone.

### Refined identity recommendation

- Windows/Steam: authenticate natively through Steamworks and link the verified Steam identity to the PSZ canonical identity.
- Android/iOS: prototype Steam OpenID in the system browser as an optional sign-in/link route, but keep the platform-required login option and store-policy compliance under review.
- EOS Connect: use only if its supported identity credential flow can be made compatible with the chosen mobile login model. The fact that Steam is listed as an EOS identity provider does not prove Steam OpenID 2.0 can be submitted as an EOS Connect Steam credential.
- Do not create separate progression for each device. All successful login routes must resolve to one canonical PSZ player identity.
- Decide entitlement rules independently for Steam PC purchase vs Google Play/App Store distribution; identity linking does not automatically transfer store ownership.

Official references:
- Valve — Steam User Authentication and Ownership / OpenID 2.0 and web authentication tickets: https://partner.steamgames.com/doc/features/auth
- Apple — App Review Guidelines, section 4.8 Login Services: https://developer.apple.com/app-store/review/guidelines/

**Verification status:** official docs establish browser OpenID and Apple's published login rule. No mobile OpenID callback, EOS Connect exchange, entitlement flow, or App Store review outcome has been tested.


## Steam Datagram Relay for non-Steam mobile clients — deeper findings (2026-12-15)

### Valve's documented cross-platform path

Valve explicitly documents that, in most cases, players on other platforms and stores can access SDR if the game meets conditions. The published conditions include: a Steam-distributed version of the game; willingness to ship timely bug/security updates; acceptance that Valve does not guarantee perpetual SDR availability to non-Steam users; a matchmaking/game-coordinator service that issues authentication credentials; and contacting Valve for the relevant SDKs and commercial/technical details. Valve says cross-platform SDR access may not be available to every partner/game.

This is stronger than the earlier assumption that mobile clients necessarily cannot use SDR. The correct status is: **technically supported as a partner-approved possibility, not automatically enabled and not guaranteed**.

### What our game coordinator would need to do

Valve's documentation describes a separate Game Coordinator SDK for non-Steam platforms. It includes:
- downloading and periodically refreshing Valve's network configuration;
- maintaining an authenticated game keypair/certificate workflow;
- issuing identity certificates for players on other platforms/stores;
- issuing time-limited SteamDatagramRelayAuthTicket credentials for a specific client-to-dedicated-server connection;
- optionally parsing relay ping locations and calculating data-center latency.

Valve says every client needs a unique identity; for non-Steam clients, a generic string identity meaningful to the matchmaker can be used where platform-specific identity is unavailable. This is a real game-coordinator responsibility and explains why some custom backend may remain even when Steamworks provides the network relay itself.

### Dedicated server requirements and hosting implications

For the SDR hosted-dedicated-server path, the server must expose the expected relay-facing UDP listener and routing identity. Valve's docs describe environment values such as SDR_LISTEN_PORT and SDR_IP and require the server to receive unsolicited traffic from relays. For optimal routing, Valve recommends hosting in a known data center participating in SDR; developers using a major hosting provider should contact Valve to discuss adding/recognizing that data center and relay placement.

Important: Valve's relay network is not the same as Valve paying for or operating our game-server compute. A third-party provider may still run our Unreal Dedicated Server process. Valve's SDR relays carry traffic and provide network protection/routing; they do not provision the match server.

### Recommended PSZ network design after this finding

Do not prematurely freeze the earlier standard UDP-only proposal. Keep two transport candidates in the prototype plan:

A. **Preferred candidate if Valve approves:** Steam Networking Sockets / SDR for Steam PC and approved Android/iOS clients, using the Game Coordinator SDK and ticket/certificate flow for non-Steam identities. Confirm that the selected integration can be used by the pinned UE 5.8 NetDriver and by Android/iOS builds; Valve's SDK access alone does not prove Unreal NetDriver integration or mobile packaging.

B. **Fallback baseline:** standard Unreal IP/UDP Dedicated Server connectivity for clients/platforms not eligible for SDR, or during SDR unavailability. This requires a reachable public UDP endpoint and robust server-side admission/authentication. It does not automatically provide relay/NAT traversal or DDoS protection; hosting network design and DDoS mitigation must be addressed separately.

Do not use player-hosted P2P/listen servers for official matches. Both candidates retain the authoritative dedicated server.

### Specific prototype and partner questions

1. Contact Valve through Steamworks Partner support and ask for the Game Coordinator SDK and cross-platform SDR access for Plague-Strike Zombie's Android/iOS builds.
2. Ask whether a UE 5.8 Unreal NetDriver integration is supported/recommended for the Game Coordinator SDK path, or whether PSZ must implement a custom SocketSubsystem/NetDriver adapter.
3. Confirm Android arm64 and iOS support, SDK distribution terms, certificate/key custody, signing/rotation, revocation, and how non-Steam mobile identities map to SteamNetworkingIdentity.
4. Ask whether the planned hosting provider/data-center regions can be included in the SDR network and whether the provider needs a separate agreement.
5. Build a minimal UE 5.8 Linux Dedicated Server and test PC Steam client + Android client + iOS client against the same server, including direct UDP fallback, relay route, reconnect and packet loss.
6. Measure latency and packet loss from Ukraine and target regions; do not select relay or hosting regions based only on map proximity.
7. Document a failover policy if Valve SDR access is unavailable for non-Steam players. Do not silently switch official matches to player-hosted P2P.

### Architecture consequence

A small PSZ game coordinator may still be justified even with Steamworks, because Valve's cross-platform SDR route explicitly requires a coordinator to issue credentials for non-Steam clients. However, this does **not** justify duplicating all Steamworks services or building a large custom matchmaker. Keep the coordinator narrow: authenticate/link PSZ player identity, authorize the exact match/server, issue SDR certificates/tickets, and provide a controlled fallback route. Queue/ranking/party services remain a separate decision and may use Steam/EOS where appropriate.

### Official Valve references

- Steam Datagram Relay — requirements for other platforms/stores: https://partner.steamgames.com/doc/features/multiplayer/steamdatagramrelay
- Steam Datagram Relay — Game Coordinator SDK, non-Steam identities, certificates and server tickets: https://partner.steamgames.com/doc/features/multiplayer/steamdatagramrelay
- Steam Datagram Relay — hosted dedicated server requirements, relay listener and data-center guidance: https://partner.steamgames.com/doc/features/multiplayer/steamdatagramrelay

**Verification status:** Valve's published documentation confirms a conditional cross-platform SDR path. We have not received Valve partner approval or SDK access, and have not tested the path in UE 5.8 or on Android/iOS. Treat it as a strong candidate, not an available/approved project capability.


## EOS services versus actual dedicated-server transport — clarification (2026-12-15)

Do not conflate EOS identity/session services with the packet transport used by Unreal gameplay replication:
- EOS Connect authenticates platform identities and returns Product User IDs.
- EOS Lobbies/Sessions provide party/session discovery and membership coordination. Epic's Sessions documentation exposes session host address metadata; it does not mean the service itself forwards Unreal gameplay packets.
- EOS P2P is a separate SDK interface for data exchange between player game clients. Epic's P2P guide explicitly describes connections between player clients. It must not be substituted for PSZ's authoritative dedicated-server requirement or treated as a dedicated-server relay guarantee.
- Unreal's NetDriver / SocketSubsystem is the component that carries the game's replicated network traffic.

UE 5.8 has an API entry for OnlineSubsystemEOS and an API entry for SocketSubsystemEOS::UNetDriverEOS (derived from UIpNetDriver). This confirms engine-level classes exist in the pinned engine documentation. It does not, by itself, prove that a particular EOS NetDriver configuration works for a Linux Dedicated Server with Windows + Android + iOS clients. Epic's general Unreal configuration article currently surfaced in this research is UE 5.9, so its sample INI configuration must not be copied into the UE 5.8 project without checking the exact 5.8 plugin source and build.

### Transport candidates to test, not assume

1. Valve SDR / Steam Networking Sockets with Valve-approved Game Coordinator SDK for Steam PC and eligible non-Steam mobile clients. This is promising because Valve documents non-Steam cross-platform access, but it requires partner access and a compatible UE 5.8 integration.
2. Standard Unreal IP/UDP NetDriver from Android/iOS/PC to a publicly reachable Linux Dedicated Server. This is a broadly compatible baseline candidate, but direct UDP requires network reachability and does not automatically provide relay/NAT traversal or DDoS protection.
3. EOS NetDriver / SocketSubsystemEOS. UE 5.8 API classes exist, but verify whether the relevant dedicated-server mode uses EOS P2P semantics or supports the intended dedicated-server topology. Do not assume EOS Sessions alone transports gameplay.

### Revised prototype test matrix

For each candidate, test all of the following against the same authoritative Linux Dedicated Server:
- Windows Steam client;
- Android client on mobile carrier network (not only same Wi-Fi);
- iOS client on mobile carrier network;
- party/session discovery separately from gameplay packet transport;
- join authorization and exact-match roster checks;
- restrictive NAT / UDP blocked network behavior;
- relay route, direct route and fallback behavior;
- packet loss, jitter, latency, reconnect and server restart;
- server IP exposure and DDoS/abuse protections;
- whether Steam SDR non-Steam access is approved and whether the hosting data center is eligible.

**Decision remains open:** do not freeze standard UDP, EOS NetDriver or Steam SDR as the sole transport until the exact UE 5.8 build and three-platform connection tests are complete.

Official references:
- Epic — UE 5.8 OnlineSubsystemEOS API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineSubsystemEOS?application_version=5.8
- Epic — UE 5.8 UNetDriverEOS API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/SocketSubsystemEOS/UNetDriverEOS?application_version=5.8
- Epic — EOS P2P guide: https://dev.epicgames.com/docs/epic-online-services/multiplayer/nat-p2p-interface/p2p-guide/p2p-intro
- Epic — EOS Sessions and Lobbies: https://dev.epicgames.com/docs/epic-online-services/multiplayer/lobbies-and-sessions/lobbies-and-sessions-introduction
- Epic — UE 5.8 Steam Sockets: https://dev.epicgames.com/documentation/unreal-engine/using-steam-sockets-in-unreal-engine

**Verification status:** documentation review only. No NetDriver has been configured or built, and no gameplay packet has been sent between a UE 5.8 dedicated server and Windows/Android/iOS clients.


## Existing backend source audit — module-by-module findings (2026-12-15)

This section is based on direct inspection of the current `main` source files and architecture notes, not on the earlier high-level inventory alone. It records what the code actually does and separates implemented components from production wiring.

### 1. Steam authentication is currently two different backend paths

**Observed in source**
- `src/steam-ticket-verifier.ts` implements a server-side call to Valve `ISteamUserAuth/AuthenticateUserTicket`. It accepts a bounded hex ticket, uses configured AppID + ticket identity + server-only API key, pins the Valve endpoint and returns the SteamID from Valve's response.
- `src/steam-auth-service.ts` then calls `SteamAccountStore.findOrCreateSteamAccount` and issues a PSZ opaque session.
- Separately, `src/trusted-reservation-command.ts` verifies a provider proof and calls `PlayerAccountIdentityStore.findAccount`; that is a read-only lookup of an already-linked canonical PSZ account. It then loads the account's trusted active match allocation.
- `src/steam-auth-http-handler.ts` and the API router expose the Steam login route, but this is not the same as the server-to-server reservation proof path.

**Important design inconsistency to resolve before production**
The general Steam login path can auto-create a Steam-backed account, while the trusted reservation path expects an existing canonical account link and rejects an unknown/unlinked identity. These can coexist only if the account-provisioning/linking policy is explicit and both paths converge on the same canonical account table and rules. Do not allow two independent account-creation paths to create divergent identities.

**Platform replacement decision**
- Steamworks client/server authentication may remove the need for a separate Steam proof exchange solely to establish a Steam player's identity at the dedicated-server boundary, if the UE 5.8 Steam GameServer auth prototype proves it.
- It does not replace PSZ account provisioning/linking policy, global sanctions, account recovery, cross-platform identity mapping or web/admin sessions.
- Keep the Steam Web API verifier as **conditional**, not mandatory. Before removal, determine whether the backend still needs to authenticate web/mobile Steam OpenID, entitlement, account-link, or cross-platform coordinator requests.
- Never treat Steam game-server auth tickets, `GetAuthTicketForWebApi` tickets and Steam OpenID assertions as interchangeable credential types.

### 2. PSZ sessions are not Steamworks sessions

**Observed in source**
- `src/session-service.ts` issues opaque random PSZ credentials, persists only token hashes, enforces idle and absolute expiry, supports token rotation/revocation and derives a per-session binding value.
- `src/postgres-session-store.ts`, `src/session-http-handler.ts`, `src/csrf-protection.ts` and the HTTP application provide the first-party session machinery.
- `src/api-http-application.ts` currently routes `/v1/auth/steam`, `/v1/session/*`, `/v1/account-links/*`, and health endpoints. It does not route the reservation issue gateway or official dedicated-server heartbeat/registry operations.

**Decision**
- **Defer/reduce for game clients** if native Steam authentication or a verified EOS Connect flow gives the game a sufficient platform identity.
- **Keep for website/admin and backend APIs** if those surfaces use first-party cookie/Bearer sessions. Steamworks does not provide PSZ website CSRF protection, admin authorization or our own session revocation policy.
- If mobile uses Steam OpenID, the backend still needs a secure callback/session handoff; OpenID itself is not a game session.
- Do not delete the session tables or migrations until all callers and web/admin requirements are mapped.

### 3. Match allocation, reservation and admission remain PSZ-specific authority

**Observed in source**
- `src/postgres-match-allocation-store.ts` reads and writes trusted account-to-match/server allocations. The writer is intended only for trusted matchmaking code.
- `src/reservation-issuer.ts` signs short-lived claims bound to account, match, server, reservation, provider identity and protocol version, then persists the reservation before returning the grant.
- `src/admission.ts` validates the verified claims against the authenticated identity and server/match context, then delegates one-time consumption to the shared authoritative store.
- The design explicitly requires atomic reservation/grant consumption and replay prevention across backend instances.

**Decision**
- **Keep the responsibility, not necessarily this exact token implementation**, for official competitive matches. Steam authentication establishes who the player is; it does not by itself establish that the player is on the approved roster for this exact PSZ match and server.
- Steam lobbies, sessions or server browser entries are not substitutes for the PSZ roster, sanction and one-time join policy.
- If a selected hosting/matchmaking provider supplies a documented server-bound admission credential that satisfies all PSZ requirements, compare it against the current grant protocol before retaining both. No such replacement is currently configured.
- Do not expose client-controlled match IDs, server IDs or account IDs as authority. The current trusted resolver deliberately loads these from backend allocation state.

### 4. Official server registry is not a server allocator or hosting integration

**Observed in source**
- `src/dedicated-server-registry.ts` provisions a database record and one-time heartbeat bearer token, stores only its digest, validates monotonic heartbeat sequence numbers and bounds player count by provisioned capacity.
- Migration `014_dedicated_server_registry.sql` stores official instance state.
- Architecture note `026` explicitly says provisioning is trusted-control-plane-only and no provisioning HTTP route, heartbeat route, scheduler, hosting provider or Unreal process is wired.
- Stale-server sweeping is a callable operation, not an automatically scheduled worker. It does not release match allocations.

**Decision**
- **Defer operational use.** Do not add public routes or a server agent until a hosting lifecycle owner is selected.
- If Edgegap or another managed host owns process lifecycle, health and allocation, integrate its authoritative lifecycle API and retain only PSZ-specific metadata/gap handling. Do not maintain duplicate heartbeat state without a concrete requirement.
- If PSZ later operates its own fleet, this registry may become useful behind a provider-neutral allocator adapter.
- Steam Game Servers registration/browser APIs can advertise and discover servers; they do not provision Unreal compute or replace a host's process lifecycle.

### 5. Community directory and official matchmaking are separate systems

**Observed in source**
- `src/directory.ts` validates and filters normalized community server records.
- `src/steam-client.ts`, `src/refresh-service.ts`, `src/refresh-loop.ts` and the file-backed HTTP handler support a Steam-derived community directory snapshot.
- The official registry in `src/dedicated-server-registry.ts` is a different data model for PSZ-operated official instances.

**Decision**
- **Steam PC:** prefer native Steam server browser/query where it meets the product UX and metadata requirements.
- **Mobile/custom web directory:** retain a thin normalized directory API only if mobile clients need to browse community servers across platforms or the native Steam browser cannot serve that surface.
- **Official ranked matches:** never treat the community directory as a matchmaker, allocator, or trusted source of server capacity.
- Reassess the file-backed snapshot and refresh loop after the PC/mobile browser UX is prototyped; do not run a custom directory by default on every platform.

### 6. Backend-to-backend security and operational foundation

**Observed in source**
- `src/service-request-auth.ts` and the nonce store authenticate trusted service requests and protect against nonce replay.
- PostgreSQL adapters provide durable account identity, sessions, reservations, allocations, rate limits and official server registry data.
- Migration runner, readiness, maintenance, backup/restore CI drill, trusted proxy handling and process bootstrap are independent of Steamworks client features.

**Decision**
- **Keep only where a retained PSZ backend API/control plane needs them.** Steamworks does not replace our own service-to-service authorization, database integrity, secret management or audit policy.
- If the backend is reduced to a smaller identity/admission/admin service, simplify deployment and schema deliberately. Do not delete old migrations or security controls as an isolated cleanup without tracing dependencies and planning a safe migration.

### 7. Concrete current wiring gaps found

The following gaps are visible in the current source and architecture notes:
1. The API router currently does not expose reservation issuance, official registry provisioning/heartbeat, or stale-server sweep routes.
2. The registry has no provider adapter that creates/terminates hosting instances and no allocator that atomically transitions a healthy server from ready to allocated.
3. The server registry heartbeat is not connected to an Unreal Dedicated Server process.
4. The match allocation store has no complete matchmaker/queue/party/region-selection service in this repository.
5. EOS Connect verifier is not implemented in the inspected source; provider-neutral interfaces alone do not authenticate EOS credentials.
6. Steam AppID, production Publisher API key and production ticket identity are not configured; source tests do not prove live Valve authentication.
7. The two Steam account paths (auto-provisioning login versus canonical linked-account reservation resolver) need one documented account lifecycle and consistent storage rules.

These are **not automatically defects** in an early-stage repository. They are unimplemented integration boundaries and must remain labelled as such.

### Updated disposition table

| Responsibility | Current status in source | Platform/host overlap | Recommended disposition |
|---|---|---|---|
| Steam identity proof | Steam Web API adapter + HTTP login path exists; live credentials absent | Steamworks GameServer auth may cover in-game Steam identity | Prototype UE 5.8 before deciding; retain backend proof only for remaining web/mobile/coordinator flows |
| Canonical PSZ account | Steam account creation + provider mapping/linking components exist | EOS Connect can link external provider identities to EOS PUID; it does not define PSZ sanctions/recovery policy | Keep one canonical identity policy if shared progression/crossplay is required; reconcile dual creation paths |
| PSZ web/native session | Implemented component + HTTP routes | Not replaced by Steam GameServer or EOS Sessions | Keep for admin/web/API; reduce/defer for game login if platform auth suffices |
| Match queue/allocator | No complete queue/allocator service observed | Steam/EOS offer session/lobby building blocks; hosting provider/Agones may allocate compute | Do not build further until provider + UE prototype selects responsibility owner |
| PSZ join authorization | Grant issuer + verifier + reservation persistence implemented as components | Platform auth alone does not express exact PSZ roster/match authorization | Keep the security requirement; compare provider credentials before deciding whether to retain custom JWT grants |
| Official server lifecycle | Registry data model + heartbeat domain logic only | Hosting provider/Agones can own lifecycle and allocation | Defer until hosting owner selected; avoid duplicate state |
| Community browser | Steam refresh/normalized directory/file snapshot components | Steam native browser is available on PC; mobile may need a custom API | Conditional on mobile/custom UX; separate from official match allocation |
| Service auth, DB, ops | Existing backend infrastructure and tests | No direct Steamworks equivalent for PSZ service trust | Retain proportionally to the backend responsibilities that survive |

### Next required prototype gates

1. Trace both Steam account flows end-to-end and choose one canonical account provisioning/linking lifecycle.
2. Build the UE 5.8 Steam client + Linux Dedicated Server authentication/registration test; record which Steam ticket/auth API is actually used at each boundary.
3. Build a minimal PSZ match roster/admission proof and test replay, wrong-account, wrong-match and wrong-server rejection against the dedicated server.
4. Choose one hosting lifecycle owner (managed provider or self-managed) and map its create/ready/allocate/terminate callbacks to PSZ.
5. Only then mark individual modules as keep, simplify, replace or remove. Until then, this audit authorizes no production-code deletion.

**Audit evidence:** source inspection of the files named above on `main`; architecture notes 001, 008–010, 013 and 026; official Valve and Epic documentation listed in this report. This is static source/documentation review. No runtime integration, live API call, UE build or production deployment was performed.


## Canonical player identity and cross-platform account lifecycle audit (2026-12-15)

This section is based on direct inspection of `src/postgres-api-runtime.ts`, the account/linking services and stores, the API router, migrations 005–013 and their tests, plus current Valve/Epic documentation.

### What is actually wired today

1. `PostgresApiRuntime` creates a Steam Web API ticket verifier using the configured AppID and Publisher API key. It composes the Steam login route, canonical account store and PSZ session issuer.
2. Steam login verifies the ticket, then `PostgresSteamAccountStore.findOrCreateSteamAccount` atomically creates a canonical `accounts` row and a `('steam', SteamID) -> account_id` identity row, or resolves the existing account for that SteamID.
3. Account linking uses a short-lived, single-use challenge bound to the authenticated PSZ account, session binding, selected provider and a hash of a high-entropy challenge token. Completion verifies a provider proof before inserting the provider identity and audit event transactionally.
4. The runtime currently passes only `{ steam: steamVerifier }` to the linking service and enables only `["steam"]` in the HTTP handler. The provider type and database schema allow `eos`, but EOS proof verification is **not configured or enabled**.
5. The API router exposes Steam login, PSZ sessions and account-link routes. The inspected runtime does not compose an EOS Connect verifier, Google/Apple mobile verifier, EOS PUID resolver or mobile login callback.
6. The canonical player resolver used by trusted match admission performs a read-only lookup in `account_platform_identities`. It does not auto-create an account from an arbitrary provider subject. This is a desirable separation: authentication/proof first, account lifecycle policy second.

### Current database identity rules

- `accounts.account_id` is the internal canonical PSZ account key.
- `account_platform_identities` has primary key `(provider, provider_subject)`: one external identity can belong to only one PSZ account.
- It also has unique constraint `(account_id, provider)`: one PSZ account can link at most one identity for each provider type.
- Supported provider labels in the schema are currently `steam` and `eos`.
- Canonical account foreign keys protect platform identity and session rows from referencing nonexistent PSZ accounts.
- Linking challenges are bound to an authenticated account/session, expire, are single-use and are audited on successful linking.

The current schema therefore models **one Steam identity plus one EOS identity per PSZ account**, not an arbitrary list of accounts per provider. That is a reasonable conservative rule for launch, but it needs explicit UX for account switching, unlinking, recovery and lost platform accounts. There is currently no unlink/recovery workflow in the inspected runtime.

### Critical implementation gap: the two Steam flows are not yet one lifecycle

The public Steam login path auto-creates a PSZ account when a verified SteamID is first seen. The account-link path instead requires the user to already have an authenticated PSZ account and then adds a Steam/EOS identity to it.

This is not inherently contradictory, but the product must define how a player who already has progress on one platform adds a second platform:
- If the player starts on PC and later uses mobile, the mobile login must resolve to the existing canonical PSZ account, not create a second account.
- If the player starts on mobile and later logs into Steam, the verified Steam identity must be linked to the already-existing account through an authenticated linking/merge flow.
- If the Steam identity is already linked to a different PSZ account, the operation must fail closed and present a support/recovery path. Never silently merge accounts based only on matching display names, email addresses or client-supplied IDs.
- If two existing accounts both contain progress, a merge must be a separate audited business operation with explicit conflict rules for progression, purchases, bans and inventory. No such merge operation is present in the inspected code.

### EOS Connect and the canonical PSZ account: recommended separation of responsibilities

Epic's current EOS documentation confirms:
- EOS Game Services use the Connect Interface and do not require players to own/sign in with an Epic Games account.
- Connect supports external identity providers including Steam, Google and Apple.
- A successful Connect login returns a product-scoped EOS Product User ID (PUID); EOS uses that identity for its Game Services.
- The player can link supported external provider accounts so the same EOS product identity can be used across platforms.

Valve's current documentation confirms:
- A Steam client can request a Web API session ticket with `GetAuthTicketForWebApi`, wait for its callback and submit it to a trusted backend for `AuthenticateUserTicket`.
- This Web API ticket flow is distinct from the Steam auth-session ticket used with `BeginAuthSession` / `ISteamGameServer::BeginAuthSession`. Do not interchange them.

**Recommended PSZ data ownership (proposed, not implemented):**
- Keep `accounts.account_id` as the PSZ-owned canonical player key for PSZ sanctions, account lifecycle, progression ownership, inventory ownership and cross-provider recovery policy. This avoids making the entire game database structurally dependent on one external provider's identifier.
- Treat SteamID and EOS PUID as verified external identity subjects mapped to that canonical account. A single account should be resolved only after a provider proof has been verified.
- If EOS Connect is adopted, store the verified PUID as an `eos` provider subject and use it as the stable cross-platform login key. Keep the SteamID link as the platform identity and store any additional provider identity only if it is needed for recovery, support or platform-specific features.
- Do not treat a PUID supplied by the client as proof. The client must complete the EOS Connect login; PSZ backend or dedicated server must verify a credential using the documented supported EOS server-side verification path before accepting the subject. That verifier does not exist in this repository today and its exact implementation must be selected from the EOS SDK/API documentation before coding.
- Do not duplicate EOS Sessions, Steam friends/lobbies or platform achievements in PSZ unless a demonstrated product requirement remains uncovered.
- Keep game profile/progression data keyed by the PSZ canonical account, not by raw SteamID, Google ID, Apple ID or a client-generated device identifier.

This model makes PSZ's canonical account the source of truth for game-owned data while EOS Connect may provide a convenient cross-platform authentication and social/session layer. It does **not** require an Epic Games account for players. It also means PSZ remains responsible for the secure mapping and account recovery policy.

### Login and linking flows to prototype

**Windows / Steam**
1. Steamworks SDK authenticates the local Steam user.
2. Obtain the credential type required by the selected boundary. For backend Web API verification, use `GetAuthTicketForWebApi` and wait for its callback; for game-server auth, use the correct session-ticket path. Never reuse one ticket type for the other.
3. If EOS Connect is used, complete Steam external-provider login and receive the PUID. Test whether UE 5.8's Steam credential handoff to EOS Connect works for the exact plugin versions.
4. Resolve the verified SteamID and/or PUID to one PSZ canonical account. First-time provisioning must be deterministic and race-safe.

**Android / iOS**
1. Use EOS Connect with a supported native provider token (Google on Android; Apple on iOS, subject to store policy and implementation requirements) or another verified login path.
2. Receive the EOS PUID from the successful Connect flow; do not accept a client-asserted PUID.
3. Resolve it to the same PSZ canonical account used by the PC player after the player has linked identities.
4. If the player chooses to sign in with an already-linked Steam account via a browser flow, validate the OpenID response server-side and separately decide how that verified Steam identity is connected to EOS Connect. Steam OpenID is not a Steam session ticket and is not itself an EOS Steam credential.

**Linking a second platform**
1. Require an authenticated existing PSZ session.
2. Create a short-lived provider-specific challenge bound to the PSZ account and current session (the current code already does this for Steam).
3. Complete the selected platform login and submit its verifiable proof.
4. Verify proof server-side and resolve the provider subject from the verified response.
5. In one database transaction, enforce uniqueness, consume the challenge and write an audit event.
6. On identity conflict, do not auto-merge; direct the user to a deliberate account recovery flow.

### Specific current code gaps and required changes (not yet implemented)

| Gap | Current source evidence | Required next work |
|---|---|---|
| EOS Connect verifier absent | Runtime configures only Steam verifier and enables only Steam link provider | Define supported EOS credential type and secure server-side verification; add integration tests and enable only after live sandbox validation |
| No mobile authentication endpoint | Router exposes `/v1/auth/steam`; no Google/Apple/EOS Connect route | Decide whether mobile login is verified directly by EOS Connect client SDK + server validation or via a PSZ backend exchange; document exact trust boundary |
| No PUID mapping in runtime | Canonical identity store supports provider subject strings, but no EOS PUID is produced/verified | Add mapping only after a real EOS Connect flow proves the PUID and linking semantics |
| First-login policy not unified | Steam login auto-provisions; account-linking attaches a provider to an existing account | Specify first platform creates account; later platforms must link to it; define account-switch/recovery UX |
| No unlink/recovery/merge operations | Inspected HTTP routes and linking service only implement start/complete | Design safe unlink safeguards, reauthentication, cooldowns, support recovery and audited merge rules before offering account management UI |
| No account deletion cascade policy in this runtime | Canonical rows have restrictive foreign keys and identity audit records | Align deletion/export/retention behavior with the project's account-deletion policy before production |
| No ownership/entitlement policy for cross-store progression | Identity mapping does not check whether the player owns each platform's build | Define per-store entitlement rules separately; shared identity does not transfer Steam/Google Play/App Store purchases |

### Decision gate

Do not replace the existing canonical PSZ account table with EOS PUID at this stage. Keep the current canonical PSZ account model and prototype EOS Connect as an external identity provider first. This is the lower-coupling path and preserves PSZ control over sanctions, recovery and progression ownership. Reconsider only if a later architecture review proves that EOS-hosted player data and identity lifecycle fully meet the game's requirements without creating unacceptable provider lock-in.

### Official references reviewed

- Valve — User Authentication and Ownership: https://partner.steamgames.com/doc/features/auth
- Valve — ISteamUser / `GetAuthTicketForWebApi`: https://partner.steamgames.com/doc/api/ISteamUser
- Epic — Identity Provider Management: https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/identity-provider-management
- Epic — EOS Overview / Game Services and Connect: https://dev.epicgames.com/docs/epic-online-services/eos-overview
- Epic — EOS Epic Account Services vs EOS Game Services / PUID: https://dev.epicgames.com/docs/epic-online-services/accounts-and-social/eos-epic-account-services/epic-account-services-intro

**Verification status:** direct source and migration review plus official documentation review. No EOS verifier, Steam/EOS linking, Android/iOS login, live EOS deployment or UE 5.8 integration has been implemented or tested.


## Account lifecycle, recovery, unlinking and deletion review (2026-12-15)

This review inspects the current backend source and database migrations on `main`, plus the project's current Privacy Policy and Account Deletion page repositories. It also checks Apple's published App Store deletion guidance and Epic's EOS Player Search documentation.

### A. Existing lifecycle capabilities versus missing operations

| Lifecycle operation | Current backend evidence | Actual status |
|---|---|---|
| First Steam login | `/v1/auth/steam` verifies Steam ticket, atomically creates or resolves a PSZ account, issues session | Implemented as a code path; live Steam credentials and API not validated |
| First EOS/mobile login | Runtime has no EOS verifier and no EOS/Google/Apple login handler | Not implemented |
| Link Steam identity to existing PSZ account | Challenge, session binding, CSRF, rate limit, provider proof, unique insert and audit event | Implemented for Steam only |
| Link EOS identity | Generic provider type/schema includes eos, but runtime verifier map and enabled provider list contain Steam only | Not implemented |
| Login from another linked platform | Steam login resolves SteamID to canonical PSZ account; no EOS/mobile login path | Partial |
| Switch a linked platform identity | Unique constraints prevent duplicate provider identity; no unlink or replace operation | Not implemented |
| Merge two existing PSZ accounts | No merge service, conflict policy or transaction workflow found | Not implemented |
| Recover account when all linked providers are lost | No recovery flow found | Not implemented |
| Revoke all sessions / log out all devices | Session service revokes one presented session token; no account-wide session revocation operation found | Not implemented |
| Delete PSZ account and associated data | No account deletion service, API route, database workflow or worker found in inspected runtime | Not implemented |
| Export player data | No export workflow found in inspected runtime | Not implemented |

### B. Important database constraints affecting deletion

- `accounts.account_id` is the canonical PSZ key.
- `account_platform_identities` has a restrictive foreign key to `accounts`; an account cannot be deleted while platform identity rows remain.
- `account_sessions` also has a restrictive foreign key to `accounts`; active and historical session rows must be handled deliberately.
- `account_identity_link_challenges` and `account_identity_audit_events` contain account IDs but migrations 006/011 do not attach them to the canonical account with foreign keys.
- Identity audit events are described as append-only, and currently record only successful `linked` actions. There is no unlink, recovery, merge or deletion event.
- The current repository does not yet contain the complete gameplay profile, inventory, purchase, progression and moderation data model. Therefore, a complete account deletion cannot be proven or implemented solely from the current auth schema.

**Consequence:** do not implement a naive `DELETE FROM accounts`. It would be blocked by restrictive foreign keys and, even if constraints were bypassed, could leave orphaned audit/challenge rows or future gameplay data. Design deletion as an explicit, dependency-ordered workflow with an inventory of every account-owned table and external service.

### C. Required account state machine (proposed)

Use an explicit PSZ account lifecycle state, separate from whether an external provider is currently linked:

- `active`: normal login and gameplay permitted subject to sanctions.
- `deletion_pending`: deletion request authenticated and confirmed; deny new gameplay sessions and new identity links; revoke all existing sessions; retain only data needed to execute the request and meet legal/security obligations.
- `deletion_processing`: controlled worker is deleting or anonymizing data across PSZ stores and configured providers.
- `deleted`: personal/profile data removed or irreversibly anonymized as applicable; a minimal tombstone may remain only where a documented legal/security purpose requires it.
- `recovery_hold` (optional, policy decision): short, clearly disclosed cancellation window before irreversible deletion. Do not introduce a grace period without deciding the legal basis, duration, user notice and whether it conflicts with applicable deletion deadlines.

Transitions must be authenticated, audited, idempotent and safe to retry. A retry must not recreate the account or restore deleted progress. The public API must not disclose whether an arbitrary SteamID, PUID or account ID exists.

### D. Linking and switching rules

1. First verified provider login creates one canonical PSZ account if no mapping exists.
2. Every later provider must be linked while the player is authenticated to the existing canonical account, or through a deliberate recovery process. Matching nicknames, email addresses, device IDs or client-supplied IDs are not proof of common ownership.
3. A provider subject already linked to another PSZ account must fail closed. Do not silently move it.
4. A player may replace a provider identity only after reauthentication with a remaining trusted login method and proof of control of the new identity. If the provider being replaced is the only login method, require an independently verified recovery path.
5. Enforce one active identity per provider per PSZ account unless a concrete product requirement justifies a more complex multi-identity schema.
6. Each successful link/unlink/recovery/merge must create an immutable security audit event. Do not store raw access tokens, auth tickets, refresh tokens or challenge secrets in the audit log.
7. Account merge is not a normal unlink/link operation. It must be a separate privileged, reviewed workflow with explicit rules for purchases, inventory, progression, achievements, bans, player reports, match history and duplicate entitlements. No merge should occur automatically.

### E. Session security and account takeover prevention

The current session design has token hashing, expiry, rotation, reuse detection and single-session revocation. However, the current service exposes only per-token revoke; no account-wide revoke-all method was found.

Before launch, add:
- Revoke all sessions by canonical account ID, atomically, for account deletion, suspected compromise, passwordless provider unlink, recovery and account merge.
- Require recent reauthentication for linking, unlinking, recovery, purchase-sensitive changes and deletion confirmation.
- Notify the account through every remaining verified contact/platform channel after a new identity is linked, removed or recovery is completed, where supported and privacy-safe.
- Add rate limits and abuse monitoring to recovery and unlink operations.
- Use generic public error messages for unknown accounts and provider conflicts to reduce account enumeration.
- Treat loss of a Steam/Google/Apple account as loss of that external credential, not as proof that a different platform account belongs to the same PSZ player.

### F. Account deletion: website and mobile-store requirements

**Current project website state**
- The Account Deletion page in `kira2000a00-art/delete-account` prepares an email via `mailto:`; it does not call a backend API and does not delete an account automatically.
- Its own wording says support must verify ownership and communicate processing time.
- The Privacy Policy explicitly describes account deletion as an intended future process and says no operational deletion system is currently available.
- This is consistent with the current backend source: no deletion route or worker was found.

**Apple App Store requirement**
- Apple's App Review Guideline 5.1.1(v) says apps supporting account creation must let users initiate account deletion from within the app. A website may be used to complete the process if the app links directly to the relevant page. Temporary deactivation alone is insufficient; the user must be told what data is retained and why.
- Apple also states that non-regulated apps should not force users to call, email or use a support flow to complete deletion. Identity confirmation can be required, but the flow must not be unnecessarily difficult.
- Therefore, the current mailto-only page is a pre-release placeholder, not a sufficient final self-service deletion system for an iOS launch. Add an in-app account deletion entry that starts an authenticated deletion request and a direct web completion route if required. A support email may remain for exceptions/appeals, not the only deletion path.

**Steam and EOS**
- Deleting a PSZ account must not claim to delete the player's separate Steam, Google or Apple platform account. Platform-held data is governed by those providers' own controls.
- EOS Player Search exposes linked-account information and administrative unlink controls. Epic notes that unlinking disconnects that external identity from the PUID and prevents future sign-in through it unless relinked; unlinking does not necessarily delete the EOS player or all EOS data.
- If PSZ enables EOS Player Data Storage, Stats, Achievements, Sanctions or other EOS features, define a separate provider data deletion/export procedure for each enabled feature. Do not assume removing an EOS linked account erases EOS player data.
- Steam account deletion is handled by Valve's own account/data process; PSZ must not attempt to delete the player's Steam account.

### G. Proposed deletion workflow (not implemented)

1. Player starts deletion from in-game account settings (mobile must support an in-app initiation path) or the authenticated PSZ website.
2. Require recent provider reauthentication and a clear confirmation that explains consequences: loss of PSZ profile/progression/inventory, what purchases may remain governed by store rules, and what limited records may be retained.
3. Create an idempotent deletion request ID; record request timestamp, verified account ID, requested scope, policy version and status. Never accept an arbitrary account ID as proof of ownership.
4. Atomically transition account to `deletion_pending`, deny new game admissions and identity links, revoke every PSZ session, invalidate pending link challenges and active reservations as policy permits.
5. Build a data inventory and execute provider-specific operations for each actually enabled EOS/Steam feature. For EOS, distinguish unlinking an external provider from deleting EOS player data.
6. Delete or irreversibly anonymize profile, inventory, progression, social data and other personal data, including derived caches and search indexes, where not subject to a valid retention exception.
7. Preserve only a narrowly scoped, documented record where legally required or reasonably necessary for fraud/security/dispute/legal claims. Separate it from active gameplay identity; restrict access and define its retention deadline.
8. Ensure backups expire under a documented backup-retention schedule. A backup copy must not silently reintroduce a deleted account during restore; maintain a deletion/tombstone reconciliation mechanism until all affected backups age out.
9. Complete the request, notify the player, and expose status without revealing sensitive internal details. Make retries safe and record completion time.
10. Test deletion against a disposable database and provider sandboxes, including retries, partial provider outage, restore-from-backup, account relogin, duplicate requests and legal-retention exceptions.

### H. Required decisions before implementation

| Decision | Recommended default | Reason |
|---|---|---|
| Canonical account key | Keep PSZ `account_id` | Avoid coupling all game-owned data to SteamID or EOS PUID |
| First provider login | Create one PSZ account from a verified provider subject | Avoid separate registration/password requirement |
| Second platform | Authenticated explicit link | Prevent accidental duplicate profiles |
| Existing identity conflict | Fail closed; support/recovery route | Never silently merge or transfer ownership |
| Unlink | Require recent reauthentication and at least one remaining login method, or verified recovery | Avoid locking out the owner |
| Merge | Manual, audited, explicit conflict policy; no automatic merge | Purchases/progression/sanctions can conflict |
| Deletion | In-app initiation + authenticated self-service workflow | Needed for mobile store compliance and reliable processing |
| Retained records | Minimal, purpose-limited, access-restricted, time-bounded | Avoid retaining the entire deleted profile |
| EOS data deletion | Per-feature provider-specific workflow | EOS unlink is not equivalent to deleting all EOS data |

### Official references reviewed

- Apple — App Review Guideline 5.1.1(v), account deletion: https://developer.apple.com/app-store/review/guidelines/#data-collection-and-storage
- Apple — Account deletion requirement and in-app initiation: https://developer.apple.com/news/?id=12m75xbj
- Epic — Player Search, linked accounts and unlinking: https://dev.epicgames.com/docs/epic-online-services/player-and-game-data/player-search
- Epic — EOS Identity Provider Management: https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/identity-provider-management
- Valve — Steam Privacy Policy and deletion of Steam account/data: https://store.steampowered.com/privacy_agreement/

**Verification status:** direct inspection of backend auth/link/session source, migrations 005–011, current Privacy Policy and Account Deletion page. Official Apple/Epic/Valve documentation reviewed. No account-deletion endpoint, worker, EOS data deletion integration or runtime test has been implemented. This section is a design/research proposal only.


### I. Cross-check of the published pre-release legal pages (2026-12-15)

The current `privacy-policy` repository and `delete-account` repository were inspected against the backend `main` source:

- The Privacy Policy labels itself as a pre-release draft and explicitly says it does not claim that all described systems are operational. Its account-deletion section says the project intends to provide deletion and that an operational system is not currently available. This matches the backend audit.
- The Account Deletion page is a request-preparation page. Its button builds a `mailto:` link to the published support address; it does not submit an authenticated API request. The page itself says the account is not deleted automatically and that ownership verification is required.
- The deletion page currently has prepared language for six languages (English, Russian, Ukrainian, German, Chinese and Arabic). The inspected translations consistently describe an email-based request and do not claim automatic deletion. This is a language-content inspection, not a complete visual/browser QA run.
- The deletion page describes possible game-owned data categories (profile, progression, combat statistics, match history, inventory and account-linking records) with qualifying wording such as "where applicable". The backend repository does not yet contain the complete gameplay/inventory/purchase/progression data model, so these are planned categories, not proof that those records are currently collected.
- The Privacy Policy specifies a 12-month general retention period for support correspondence after a request is closed, subject to stated exceptions. It separately says retention periods for future account, gameplay, moderation, security-log and transaction data, including backups, must be set before collection begins. This is a policy statement for the support mailbox; it is not evidence of an automated Gmail deletion mechanism.
- The backend schema confirms that `accounts` has restrictive foreign keys from `account_platform_identities` and `account_sessions`. The existing schema does not provide a safe one-statement account deletion operation. Identity-link audit events are append-only and no unlink/deletion event workflow is present.
- The backend API router exposes Steam authentication, session management and account-link routes; no account-deletion route or deletion worker was found in the inspected runtime.

**Result:** the legal pages currently describe a pre-release/manual request process, and the backend currently has no operational deletion workflow. The wording is appropriately qualified as pre-release; it must not be presented as a live self-service deletion feature. Before launch, implement and test an authenticated deletion workflow, add an in-app initiation route for mobile, inventory every account-owned data store/provider, and define retention/deletion behavior for backups and narrowly retained security/legal records.

**Scope of this check:** repository source and page text were inspected. No live email was sent, no account was deleted, no backend code was changed, and no end-to-end deletion test was run.


## 8. Sanctions, bans and enforcement boundary audit (2026-12-15)

### A. What the current backend actually enforces

Inspected `src/admission.ts`, `src/postgres-admission-store.ts`, `src/trusted-reservation-command.ts`, `migrations/001_admission_store.sql`, the admission contract and the dedicated-server admission security review.

Implemented in source:
- Admission grants are validated for signature-verifier result, issuer, audience, time window, canonical PSZ account, provider and provider subject, match ID and server instance.
- PostgreSQL admission consumption is transactional. A reservation is changed from `reserved` to `consumed` and a unique grant ID (`jti`) is inserted in the same transaction. Reuse/replay is rejected.
- Trusted reservation resolution obtains the platform subject from a provider verifier, resolves the already-linked canonical PSZ account and reads an active allocation. It does not accept client-supplied account/match/server identifiers as authority.
- Admission fails closed when the verifier or admission store is unavailable.

Not found in the inspected `main` runtime:
- No sanctions/bans table, sanction domain service, sanction API route or sanction enforcement worker.
- No global PSZ account ban check in trusted reservation resolution or admission authorization.
- No community-server-local ban store or server-admin ban enforcement API.
- No report/review/appeal workflow, evidence retention model, sanction expiry scheduler or moderation audit trail.
- No account deletion/re-registration or identity-link lifecycle integration with sanctions.

**Conclusion:** the backend has a reservation/admission replay defence, but that is not a ban system. A validly authenticated account can currently pass the inspected admission logic if it has a valid allocation and grant; the inspected code contains no sanction lookup that would reject a globally sanctioned account. This is a source-scope finding, not a claim about any uninspected external service.

### B. Required sanction scopes for PSZ

Preserve the project's intended distinction between two independent authorities:

1. **Community-server sanction (local scope):** a server owner/admin may ban or restrict a player on that particular community server. It must not automatically ban the player from other community servers or official PSZ services.
2. **Developer-issued global sanction:** the PSZ operator may restrict an account from the whole game and/or official online services for substantiated serious violations such as confirmed cheating, compromise or threats to service security. The scope and duration must be explicit and reviewable.

These scopes must not share an ambiguous `banned=true` flag. Every sanction needs an explicit issuer, scope, target, reason code, creation time, optional expiry, status, evidence/reference, and audit history.

### C. Canonical account and identity rules

- Attach global sanctions to the canonical PSZ `account_id`, not only to SteamID, EOS PUID, Apple subject, Google subject, device ID or display name. A sanction must follow the same PSZ account when the player uses another already-linked provider identity.
- Resolve the provider proof to the canonical account first, then check global sanctions before issuing a match reservation and again at the authoritative admission boundary. The second check protects against a sanction issued after matchmaking allocated the player.
- Never trust a client-supplied account ID or a platform identifier without successful provider verification.
- Linking another provider identity must not clear or bypass an account-level global sanction.
- Do not silently merge two canonical accounts to evade identity conflicts. Any future account merge must transfer or reconcile sanctions under an explicit, audited policy.
- Account deletion must not silently erase a legally/security-justified sanction record or make a still-valid global restriction disappear. Define a narrow retained pseudonymous record, legal basis, access controls and retention period before launch; do not retain the entire deleted profile by default.
- A community-server ban remains scoped to that server's stable server ID and must not be promoted to a global sanction by the server owner.

### D. Enforcement and lifecycle requirements before production

1. Add a dedicated sanction domain model with separate global and per-community-server scopes; use explicit states such as active, expired, revoked and appealed rather than a single boolean.
2. Add a global-sanction check to the trusted reservation issuance path and the dedicated-server admission path. Define fail-closed behavior if the authoritative sanction store is unavailable on official servers.
3. Give each community server an isolated local ban namespace keyed by stable server ID; server admins must not gain write access to global sanctions.
4. Add authenticated, permission-checked admin operations, reason codes, expiry, audit events and appeal/review support. Protect against unauthorized admin escalation.
5. Specify reconnect behavior, temporary bans, permanent bans, expiry clock source, revocation propagation and cache invalidation. A cache must never extend a revoked sanction beyond the documented propagation bound.
6. Integrate account deletion with sanction retention so deletion cannot become an automatic ban-evasion mechanism, while honoring applicable deletion obligations.
7. Test alternate linked identities, new device login, relinking, concurrent sanction issuance during matchmaking, sanction after reservation but before join, expired/revoked sanctions, store outage, server-local ban isolation and account deletion.

### E. Verification status

Direct source and migration inspection only. No sanction system was implemented or tested in this change. No production account or server was banned. No UE 5.8 integration, live provider authentication, community server runtime, or deployment was available for verification. This section records missing functionality and a proposed security boundary; it does not claim the project already enforces these rules.


## 9. Anti-cheat, client trust and network-action security audit (2026-12-15)

### A. Audit boundary and repository inventory

The backend repository tree was searched for anti-cheat, RPC, Unreal gameplay/networking, admission, reservation, security and rate-limit modules. It contains backend TypeScript, PostgreSQL migrations/tests and research documents. It does not contain the Plague-Strike Zombie Unreal project, game C++ classes, Blueprint assets, a Dedicated Server target, client binaries, packet captures or an anti-cheat SDK integration.

Therefore this is a backend trust-boundary audit plus a requirements review against the existing UE networking research. It is not a source audit of actual UE RPC declarations or a test of game-process tampering.

### B. Existing backend controls verified in source

- `src/service-request-auth.ts` authenticates backend-to-backend requests with HMAC-SHA256 over a canonical message containing key ID, HTTP method, exact request target, timestamp, nonce and SHA-256 body digest. It checks a bounded clock skew, uses constant-time signature comparison, checks server-configured permissions and claims the nonce in a shared store. Nonce-store failure returns unavailable rather than authenticating.
- `src/postgres-service-request-nonce-store.ts` uses a PostgreSQL uniqueness constraint/upsert condition so a nonce cannot be claimed twice for the same principal while its claim remains live.
- `src/node-api-server.ts` removes any caller-supplied `x-psz-runtime-client-key` header and inserts the key resolved by the trusted runtime/proxy callback. It bounds request bodies and HTTP headers and sets request/header/keep-alive timeouts.
- The Steam-auth, session and account-link handlers have PostgreSQL fixed-window rate limiters. The runtime obtains the client key from the injected runtime header, not directly from an arbitrary public request header.
- `src/trusted-reservation-command.ts` accepts only a provider and platform proof in its request body, verifies the proof through a configured provider verifier, resolves an existing canonical PSZ account and reads the active allocation from trusted backend state. It does not accept client-provided account, match or server IDs as authority.
- `src/reservation-issuer.ts` limits grant lifetime to at most 300 seconds and binds the signed grant to account, provider identity, match, server instance, reservation and protocol version.
- `src/jose-admission.ts` verifies a preconfigured public key and a fixed algorithm/issuer/audience/type/required-claim policy; it does not fetch a key URL from token-controlled input.
- The admission store performs one-time reservation consumption and grant-ID replay protection transactionally, as recorded in the preceding admission audit.
- `src/dedicated-server-registry.ts` generates a random heartbeat bearer token, stores only its SHA-256 digest, rejects non-monotonic heartbeat sequence numbers and rejects player counts above provisioned capacity.

These controls protect backend service identity, account/match admission and selected HTTP abuse surfaces. They do not inspect the game client's memory, aim, view angles, movement simulation or weapon state.

### C. Important missing or unwired controls

- The reservation issue gateway exists as a module, but the inspected API router/runtime does not expose it as a public route. The official registry heartbeat/provisioning methods are likewise not wired to HTTP routes or a UE Dedicated Server heartbeat agent.
- The reservation gateway uses the service-request authenticator and its permission scope, but no dedicated per-principal/per-client rate limiter for reservation issuance was found in the gateway. Add bounded quotas before exposing it publicly or to a high-volume trusted caller.
- No UE RPC declarations or gameplay handlers are present in this repository. Actual server-side validation of fire, reload, weapon switch, movement, jump, crouch, grenade, mine, infection, inventory, buy, team, round and objective actions cannot be confirmed.
- No server-side lag-compensation/rewind implementation, hit validation, shot-rate enforcement, ammo/cooldown validation, movement envelope checks, impossible-state detection or authoritative combat telemetry was found here.
- No anti-cheat telemetry ingestion, detection pipeline, evidence review, false-positive handling or enforcement integration was found.
- No client integrity/anti-tamper integration is present. Even if one is later adopted, it must be treated as a detection signal, not as the authority for damage, inventory, movement or match outcomes.
- The dedicated-server heartbeat is a bearer-token mechanism with monotonic sequence and capacity checks. The inspected method does not itself prove the sender is the intended cloud provider instance through provider attestation or a mutually authenticated transport; deployment-level isolation and secret handling remain required. Heartbeat freshness is recorded, but there is no wired scheduler/allocator or runtime route in this repository.

### D. Required trust model for Plague-Strike Zombie

1. **The client sends intent, not outcomes.** A client may request a shot, movement input, reload, equipment use or interaction. It must not authoritatively declare a hit, damage amount, health, ammo, infection state, inventory contents, objective completion, score, cooldown completion or match result.
2. **Dedicated Server owns gameplay truth.** It validates the owning connection, current pawn/weapon/equipment, team and round phase, alive/stunned/infected state, distance, line of sight, ammunition, cooldown, reload state, fire mode, allowed movement envelope and action rate before applying a state change.
3. **Validate both semantics and resource cost.** Every client-originated RPC needs a maximum payload size, bounded frequency, server-side cost budget and explicit rejection behavior. A validly owned RPC can still contain impossible or abusive values.
4. **Use server-side simulation for movement and combat.** Do not accept client-reported transform, velocity, hit result or target as final truth. Where prediction/rewind is required, the server should validate against bounded historical state and documented latency limits.
5. **Replicate confirmed state, not client claims.** Health, ammo, weapon state, infection, team, round/objective state and match results must derive from server-owned transitions. Cosmetic client effects may be predicted locally but must not affect authoritative state.
6. **Fail closed for official competitive admission.** Missing/failed mandatory platform authentication, invalid join grant, wrong server/match, expired/replayed grant or unavailable authoritative sanction/admission store must not silently fall back to unauthenticated play.
7. **Separate security signals from sanctions.** Suspicious aim/movement/packet patterns and client-integrity alerts should create telemetry/evidence with confidence and provenance. They should not automatically create a permanent global ban from one heuristic. Global sanctions remain canonical-account scoped and auditable; community bans remain server-local.
8. **Keep secrets out of public clients.** No Steam Publisher API key, EOS trusted-server secret, backend HMAC secret, private signing key or hosting-provider API credential may be embedded in a client build. Dedicated-server secrets must be scoped, rotated and isolated per environment/role.

### E. Required RPC/network registry fields

Before gameplay networking is implemented, each RPC/action should have a registry entry containing at least:
- RPC/action name and owning class;
- caller/ownership requirement and direction;
- reliable/unreliable policy;
- allowed game phases and player states;
- validated inputs, numeric bounds and maximum serialized payload;
- server-side semantic checks and authoritative state transition;
- per-connection and global rate/cost limits;
- replication/result path and whether the action can be predicted cosmetically;
- abuse telemetry/rejection reason;
- automated tests for spoofed ownership, malformed values, replay, spam, stale state and disconnect/reconnect.

High-frequency movement input should not be implemented as an unbounded stream of reliable RPCs. Use the appropriate Unreal movement replication/prediction path and verify its server authority in the pinned UE 5.8 build.

### F. Minimum gameplay security test matrix

When the UE 5.8 project and a runnable Dedicated Server exist, add automated tests for:
- client attempts to damage another player without a valid server-validated shot;
- fire/reload spam, impossible fire cadence, empty-ammo fire and weapon-switch abuse;
- forged target/hit claims, excessive range, blocked line of sight and invalid rewind timestamps;
- teleport, excessive acceleration/speed, invalid air-control/jump state and movement while dead or otherwise restricted;
- forged inventory/equipment/buy/objective/infection/round-state changes;
- RPC calls from a non-owning client, malformed/oversized payloads and stale actor references;
- packet loss, duplication, reordering, jitter and high latency while preserving server authority;
- server restart/reconnect, expired/replayed join grants and unavailable auth/admission dependencies;
- telemetry volume limits, privacy/retention controls and review of false positives.

### G. Audit conclusion and verification status

The backend has meaningful cryptographic service authentication, trusted identity-to-allocation resolution, short-lived server-bound join grants, replay protection and selected API rate limits. Those are useful foundations, but they are not an anti-cheat system and do not establish that gameplay RPCs are secure.

The highest-priority next security work is not to add a generic anti-cheat SDK blindly. It is to implement and test the UE 5.8 server-authoritative gameplay path, define a complete RPC/action registry, enforce action-specific server validation and rate/cost limits, and connect the existing admission/sanction boundaries to the actual Dedicated Server.

Verification performed: direct backend source/tree inspection and review of the existing UE networking/admission research documents. No UE source was available in this repository; no client binary, Dedicated Server, anti-cheat product, packet capture or live deployment was tested. No gameplay anti-cheat capability is claimed as implemented.


## 10. Cross-platform commerce, purchases and entitlement audit (2026-12-15)

### A. Existing PSZ backend state

Inspected the complete repository tree, all current migration names (001–014), `src/api-http-application.ts`, `src/postgres-api-runtime.ts`, `src/contracts.ts`, `src/reservation-issuer.ts` and `src/trusted-reservation-command.ts`.

No purchase, payment, billing, receipt, store transaction, SKU catalog, entitlement, wallet, virtual-currency, inventory, battle-pass or refund module/table/route was found in the inspected backend repository. The API router currently exposes Steam authentication, session management, account linking and health endpoints. The canonical PSZ account is present and is a suitable future owner key, but there is no commerce implementation connected to it.

**Status:** no purchase verification, item grant, cross-store inventory, refund reversal or paid-content entitlement is implemented in this repository. This is a repository-scope finding; it does not rule out uninspected external systems.

### B. Store rules and provider responsibilities

Official provider documentation reviewed on 2026-12-15:

- **Steam:** for in-game purchases made by Steam customers, Steamworks requires the Microtransaction API so customers purchase through Steam Wallet. The documented flow is server-created unique 64-bit Order ID, `InitTxn`, authorization callback, server-side `FinalizeTxn`, then regular `GetReport` reconciliation. Steam says grant items only after successful finalization. Reversed/refunded/chargeback statuses must be handled, and its fraud guidance recommends restricting trade/gifting of newly purchased items for at least 72 hours and reconciling transaction status at least daily. Sources: https://partner.steamgames.com/doc/features/microtransactions and https://partner.steamgames.com/doc/features/microtransactions/implementation
- **Apple App Store:** digital goods/features/currency/subscriptions consumed in the app generally require Apple In-App Purchase, subject to the specific guideline exceptions and storefront rules. Apple explicitly allows multiplatform services to let users access content, subscriptions, features and even consumable items acquired on another platform, provided those items are also available as in-app purchases within the app. Purchased IAP currency must not expire. Paid randomized-item mechanics require odds disclosure before purchase. Source: https://developer.apple.com/app-store/review/guidelines/ (sections 3.1.1 and 3.1.3(b)).
- **Google Play:** digital goods, virtual currency, subscriptions and in-app features in Play-distributed apps generally require Google Play Billing unless an applicable exception/program applies. In-app virtual currency must only be used within the app/game title for which it was purchased. Regional alternative-billing/external-offer programs have enrollment and program requirements; do not assume they apply globally. Paid randomized-item odds must be disclosed in advance. Source: https://support.google.com/googleplay/android-developer/answer/9858738
- **Google purchase verification:** send the purchase token to the backend, treat it as a unique purchase identifier, verify it with Google Play Developer API, grant only for `PURCHASED` state, and acknowledge/consume from the trusted backend. Process RTDN notifications idempotently and query Google for the authoritative current state because RTDN is a change signal, not a complete purchase record. Sources: https://developer.android.com/google/play/billing/security and https://developer.android.com/google/play/billing/backend
- **Apple purchase verification:** verify Apple-signed transaction data on the server using the App Store Server API / StoreKit signed transaction JWS and process App Store Server Notifications V2. Apple's legacy `verifyReceipt` endpoint is deprecated. Sources: https://developer.apple.com/documentation/storekit/transaction, https://developer.apple.com/documentation/appstoreserverapi and https://developer.apple.com/documentation/storekit/enabling-app-store-server-notifications
- **EOS Ecom:** the Ecom interface is documented for monetization and ownership verification for the Epic Games Store. It is not a universal payment processor for Steam, Apple App Store and Google Play. If PSZ uses EOS Connect for identity, that does not make EOS Ecom the common cross-store commerce ledger. Sources: https://dev.epicgames.com/docs/epic-games-store/services/ecom/ecom-overview?lang=en-US and https://dev.epicgames.com/docs/web-api-ref/ecom-web-apis?lang=en-US

Store policies and regional programs change. Re-check the current rules for each storefront/country before enabling purchase links or submitting the mobile apps; this audit is not legal advice or a guarantee of app review approval.

### C. Recommended PSZ commerce architecture (proposal, not implemented)

1. **PSZ canonical account owns the game inventory.** Use internal `account_id` as the owner of entitlements, currency ledger and cosmetic inventory. Never key the inventory only by SteamID, Apple ID, Google account, device ID or display name. A verified store transaction must be mapped to the authenticated PSZ account that initiated it.
2. **Store providers process payment; PSZ backend authorizes grants.** Keep separate provider adapters for Steam Microtransactions, Apple App Store Server API/Notifications and Google Play Developer API/RTDN. A store's client callback is not sufficient authority to grant items.
3. **One internal catalog, multiple store product mappings.** Give each PSZ product a stable internal product ID, product type, grant definition and version. Map it to the appropriate Steam item/price, Apple product ID and Google Play product ID. Store prices, tax, currency presentation and availability remain provider/storefront-specific; do not hardcode one global client price as the final charge.
4. **Persist the purchase before external calls.** Create a pending PSZ order with a unique internal order ID and canonical account ID; then invoke the provider flow. Persist provider transaction identifiers and every state transition. Use provider-specific unique keys: Steam Order ID, Google purchase token, Apple transaction ID (and original transaction ID where subscription lineage matters). Enforce uniqueness and idempotency in PostgreSQL.
5. **Verify, then grant atomically.** Validate provider signature/status on trusted backend, validate product/SKU, quantity, app/product/environment, currency/price where available, and account mapping. In one database transaction, record the verified provider transaction, append a ledger entry and grant the entitlement exactly once. Never accept client-supplied product grants, balance changes or ownership claims.
6. **Handle asynchronous state changes.** Implement durable inbox/outbox or equivalent retryable notification processing for Steam GetReport reconciliation, Apple Server Notifications V2 and Google RTDN. Deduplicate notification IDs, tolerate retries/out-of-order delivery, fetch provider state where required, and reconcile periodically.
7. **Model reversals explicitly.** Refunds, chargebacks, revoked purchases and subscription expiration must create audited compensating ledger entries or entitlement revocations. Do not delete the original transaction or rewrite history. Define what happens if purchased currency was already spent; avoid allowing negative balances or silent loss of unrelated earned items.
8. **Keep purchase and gameplay inventory separate.** The commerce ledger records money/store events and grants. The gameplay inventory records owned cosmetic/equipment entitlements and their current state. A cosmetic unlock is an entitlement, not a client-side editable item row.
9. **No paid gameplay advantage.** For PSZ's competitive tactical shooter direction, keep paid content cosmetic or otherwise non-competitive. Battle Pass rewards should not alter weapon damage, movement, hitboxes, health or competitive matchmaking.
10. **Avoid paid random loot boxes at launch.** If randomized paid rewards are ever considered, implement probability disclosure and all applicable country/store restrictions before sale. A deterministic cosmetic store and transparent Battle Pass are simpler to audit.
11. **Delay player-to-player trading/gifting.** Steam's guidance highlights fraud and recommends a 72-hour hold for newly purchased tradable goods. If PSZ later permits trading, implement trade locks, account-age/risk controls, immutable transfer history and refund clawback rules first. Initial launch should avoid tradable premium currency and player-to-player resale.
12. **No client secrets.** Steam Publisher API keys, Apple private API keys, Google service-account credentials, webhook secrets and PSZ signing keys remain server-side. Client sends a provider transaction token/identifier only; backend independently verifies it.

### D. Important cross-platform policy/product decision

A single PSZ account and shared cosmetic inventory is a sound target architecture, but **do not assume that every storefront license or purchase automatically transfers across PC, Android and iOS**.

- Apple guideline 3.1.3(b) expressly permits access across platforms to qualifying content and consumable items acquired elsewhere when those items are also offered as IAP in the app.
- Google Play requires Play Billing for in-app digital purchases unless a documented program/exception applies, and limits in-app virtual currency to the app/game title for which it was purchased. Confirm the exact product design and regional policy before treating platform-specific currency balances as fully interchangeable.
- Steam purchases must use the Steam Microtransaction flow for Steam customers. A Steam purchase record is not an Apple or Google receipt, and neither mobile store's receipt proves a Steam Wallet transaction.

Recommended launch policy: shared PSZ account identity and shared cosmetic entitlements after backend verification; each platform uses its required payment rail; SKU and transaction records preserve their originating store. Decide explicitly whether premium currency is platform-scoped or shared, and validate that decision against each store's current terms before implementing it. Do not sell one platform's app license as automatically unlocking another platform's paid app unless the storefront terms and product configuration have been confirmed.

### E. Suggested minimum data model

- `commerce_products`: stable internal product ID, type, active/version state, grant definition.
- `commerce_store_products`: provider, app/package/product identifiers, storefront/region mapping, provider SKU.
- `commerce_orders`: internal order ID, canonical account ID, provider, expected product/quantity, pending/terminal state, timestamps.
- `commerce_provider_transactions`: provider transaction ID/token, order ID, environment, provider status, raw-payload digest/reference, verified time; unique provider transaction key.
- `commerce_events`: append-only verified purchase/refund/chargeback/renewal/revocation event history with idempotency key.
- `account_entitlements`: canonical account, product/entitlement, source transaction, grant/revoke status, effective period.
- `account_currency_ledger`: append-only positive/negative entries with source transaction/reason and idempotency key; balance derived or transactionally maintained with reconciliation.
- `provider_notification_inbox`: provider notification/event ID, payload digest, received/processed state, retry metadata.
- `commerce_audit_events`: administrative catalog/grant/reversal changes with actor, reason and audit timestamp.

This is a proposed logical model, not a claim that these tables already exist. Final schema should be driven by selected product types (one-time cosmetic, consumable currency, Battle Pass entitlement, subscription if any) and provider API constraints.

### F. Required tests before enabling purchases

- forged/invalid/expired provider token, wrong App ID/package/product/environment and account mismatch;
- same transaction submitted repeatedly or concurrently; duplicate callbacks and duplicate notifications;
- pending, canceled, declined, refunded, partial refund, chargeback, revoked and subscription-expired states;
- provider outage, delayed callback, notification retry/out-of-order arrival and periodic reconciliation;
- transaction verified but database grant fails; database commits but provider acknowledgement fails; safe recovery without double-grant;
- one purchase attempted against two PSZ accounts; one account linked to multiple platforms; account recovery/linking and deletion lifecycle;
- currency ledger concurrency, insufficient balance, integer precision, currency conversion and no client-authoritative balance changes;
- platform-specific SKU mapping, regional price display, cross-platform entitlement access and store-policy review;
- refund after currency spend or item transfer; trade lock and clawback behavior if trading is ever enabled.

### G. Verification status and conclusion

Direct repository tree, migration list, router, runtime composition, contracts and relevant account/admission modules were inspected. No commerce-related table, route, provider adapter, purchase verifier, entitlement grant or inventory ledger was found. Official Steam, Apple, Google and Epic documentation was reviewed.

No payment provider was configured or contacted. No purchase was made, no money moved, no entitlement granted/revoked, no mobile app review was submitted, and no payment integration test was run. The architecture above is a researched proposal only.

**Conclusion:** retain the PSZ canonical account model, but build commerce as a separate provider-verified subsystem. Steam, Apple and Google each confirm their own transaction; PSZ backend owns the unified account-level entitlement ledger and applies grants only after trusted verification. EOS Ecom is not the cross-store solution.


## 11. Community-server operations, monetization and authority boundaries (2026-12-15)

### A. Existing implementation and evidence boundary

The current repository distinguishes two server concepts:

- `src/directory.ts` and the Steam-derived refresh/snapshot path normalize and filter community server listings. The normalized directory record contains Steam server identity, display name, address/ports, map, game mode, version, player counts, password flag, region, tags and last-seen time.
- `src/dedicated-server-registry.ts` plus migration `014_dedicated_server_registry.sql` model official PSZ dedicated-server instances provisioned by trusted control-plane code. The registry stores provider instance identity, region, build, port, capacity, status and a hashed heartbeat token; it does not model community owners, staff, server-local permissions, server subscriptions, server shops or local ban records.

The directory parser is a discovery/metadata layer, not proof of ownership or authorization. A Steam server ID/listing must never by itself grant an account administrative rights over that server.

The inspected repository contains no community-server owner claim/verification flow, server-owner role model, delegated admin permissions, local server configuration API, paid server subscription, donation processing, community store, perk entitlement, community payment ledger, or community-ban persistence/API. The existing official server registry is not a substitute for those systems.

**Status:** these capabilities are not implemented in the inspected repository. This is a repository-scope finding; it does not rule out external tools or systems not present in this repository.

### B. What the official platform documentation establishes

1. **Community hosting is an intended Steamworks model.** Valve's Game Servers documentation explicitly says a developer may host dedicated servers itself or allow the community to host them. It describes the Steam server browser and points developers to separate instructions for distributing dedicated-server files. This establishes support for community-hosted dedicated servers; it does not, by itself, establish blanket permission for every possible paid perk, resale, subscription or monetization scheme. Source: https://partner.steamgames.com/doc/features/multiplayer/game_servers
2. **Dedicated-server distribution has its own Steamworks setup.** Valve documents a separate TOOL App ID and dedicated-server redistributables for distributing server software through Steam. Source: https://partner.steamgames.com/doc/sdk/uploading/distributing_gs
3. **Do not treat the general Steam Subscriber Agreement as a complete community-server monetization ruling.** Its general restrictions discuss personal/non-commercial use and commercial exploitation, but the exact permissions applicable to a developer-authorized dedicated-server program, server operators and a specific paid-perk model require review of the applicable Steamworks agreements/rules and, where ambiguous, written Valve clarification. Source: https://store.steampowered.com/subscriber_agreement/
4. **Apple mobile clients:** Apple guideline 3.1.1 generally requires IAP when an app unlocks in-app features, functionality, digital content or premium access. Guideline 3.1.3(b) permits qualifying multiplatform services to let users access content/features acquired elsewhere, including consumables in multiplatform games, provided those items are also available as IAP in the app. Regional external-purchase entitlements and storefront rules are separate and must not be assumed. Source: https://developer.apple.com/app-store/review/guidelines/
5. **Google Play mobile clients:** Play-distributed apps that require or accept payment for access to in-app features/services/digital goods generally must use Google Play Billing unless a stated exception or enrolled program applies. The policy explicitly covers items, subscriptions, app functionality/content and cloud services; it also restricts in-app links/calls to action that lead to other payment methods outside eligible programs. Source: https://support.google.com/googleplay/android-developer/answer/9858738
6. **Important unresolved classification:** a payment made directly to an independently operated community server owner may be different from a payment collected or facilitated by the PSZ app/developer. But if the PSZ mobile app advertises, links to, processes or unlocks paid digital perks in the app, store rules may apply. The exact arrangement must be reviewed against the current storefront policy and legal structure before enabling it. This audit does not conclude that external server-owner payments are automatically permitted or prohibited.

### C. Recommended authority model

Keep four separate authority domains. Do not let one role silently inherit another:

1. **PSZ developer/operator:** controls official matchmaking, official server fleet, global account sanctions, global PSZ commerce catalog and global game entitlements.
2. **Community server owner:** controls only the specific registered community server(s) they have proven authority over. May configure allowed server settings, appoint/revoke staff and apply local moderation actions within the published PSZ rules.
3. **Community server staff:** receive only delegated permissions from that server's owner, such as mute, kick, temporary ban or map/vote management. Permissions should be individually scoped and revocable.
4. **Player:** owns their canonical PSZ account and globally verified PSZ entitlements. A community server may grant access to its own local features, but must not rewrite or impersonate the player's global PSZ inventory, wallet, account identity or official progression.

A community server owner must not be able to:
- issue or revoke global PSZ bans/sanctions;
- ban a player from unrelated community servers or official matchmaking;
- grant global PSZ cosmetics, Battle Pass levels, premium currency or achievements;
- change official matchmaking rating, official match results or official progression;
- inspect private account/payment credentials or unrelated account data;
- use a community-server credential to call official control-plane provisioning or global administration APIs.

The server's local moderation scope should be keyed by a stable PSZ-issued `community_server_id`, not by a mutable display name, IP address, Steam listing text or owner-supplied identifier.

### D. Monetization models: classification and recommendation

The following are product architecture options, not existing functionality or final legal approval.

| Model | Scope | Recommendation |
|---|---|---|
| Owner pays hosting provider | Real-world hosting service outside PSZ gameplay economy | Allow as independent operator activity, subject to hosting/provider terms. PSZ need not process the payment. |
| Voluntary donation to server owner with no gameplay entitlement | Support for that community operator | Potentially simplest, but do not add in-app purchase links or imply special in-game benefits. Confirm legal/payment and storefront treatment for the actual flow. |
| Paid queue priority / reserved slot / VIP access | Access advantage on one community server | Defer. It is an in-app digital access benefit; mobile store payment rules and clear disclosure must be addressed. Must be local to that server only. |
| Server-local cosmetic tag, chat badge or visual effect | Cosmetic feature on one community server | Possible future candidate only if technically isolated and storefront-compliant. It must not become a global PSZ cosmetic entitlement unless separately purchased/granted through the official PSZ catalog. |
| Server-local gameplay perks (extra health, damage, speed, weapons, immunity, faster progression) | Gameplay advantage on one community server | Do not support in the standard competitive ruleset. It undermines fair play and creates inconsistent balance. If custom gameplay is ever allowed, isolate it in clearly labelled custom-rule servers and exclude those servers from official ranking/progression. |
| Community-server currency/shop | Local economy | Defer. If ever introduced, currency must be server-local, non-transferable to PSZ wallet, non-redeemable for global goods and unavailable on official servers. Requires fraud, refund, ledger and platform-policy review. |
| Community owner sells global PSZ items or premium currency | Global account economy | Prohibit. Only PSZ-controlled provider-verified commerce may grant global entitlements or currency. |
| Community owner charges for admin/moderator status | Authority over other users | Prohibit paid moderation authority. Server owner may appoint staff, but administrative power must be granted by role, audited and revocable—not sold as a player perk. |

**Recommended initial launch:** community servers may be independently hosted and moderated, with no integrated paid perks, server shop, community currency or in-app donation/payment flow. Owners can cover their own hosting costs independently, but PSZ should not present or facilitate payments until the precise model has been cleared for Steam, Apple and Google distribution.

### E. Separate server-local entitlements from PSZ-wide commerce

If a later version supports paid or earned community perks, create a separate namespace and data model. Do not reuse `account_entitlements` or `account_currency_ledger` for server-local benefits.

Suggested future logical entities:

- `community_servers`: PSZ-issued stable server ID, verified owner account, listing metadata, lifecycle state and policy version.
- `community_server_memberships`: owner/staff account, role, grantor, granted-at, revoked-at and server scope.
- `community_server_permissions`: explicit permission keys, role bindings and immutable permission version.
- `community_server_sanctions`: account, server ID, sanction type, reason code, expiry, issuer and appeal/review state.
- `community_server_entitlements`: account, server ID, local perk ID, source and effective interval; no global PSZ entitlement side effects.
- `community_server_transactions`: only if PSZ itself later processes a compliant local purchase; provider, order, account, server ID, status and idempotency key.
- `community_server_audit_events`: append-only records for ownership changes, staff changes, permission edits, moderation, perk grants/revocations and configuration changes.

Do not add these tables until the owner lifecycle, billing model and mobile policy are decided. In particular, do not let community-server-local balances be converted into PSZ premium currency or global cosmetics.

### F. Server ownership verification and secure administration

Before an owner dashboard exists, define an ownership proof that cannot be satisfied by editing a public server name or copying a SteamID from a listing. Candidate flow:

1. A signed-in PSZ account requests registration and receives a pending PSZ server ID.
2. The operator starts the dedicated server with a one-time, server-scoped claim secret or performs an equivalent challenge through a trusted server control channel.
3. The backend verifies the challenge and binds the instance to the account/organization that completed it.
4. The backend issues a server-specific credential with only that server's allowed scopes; raw credentials are shown once, stored hashed where possible, rotated and revocable.
5. Ownership transfer requires re-verification, confirmation by the current owner where available, audit logging and a recovery path.
6. Staff accounts receive short-lived or revocable role assignments; they never receive the owner's root credential.

Do not use a Steam server listing, server name, IP address or player presence as sole proof of control. A compromised community server credential must not be able to provision official PSZ servers, issue global sanctions or access another server's local data.

### G. Policy, disclosure and operational controls

Every listed community server should expose consistent, machine-readable and user-visible labels for:
- official vs community-operated status;
- owner/operator identity or public organization name;
- region, mode, map and capacity;
- password/whitelist status;
- custom gameplay rules and whether official progression/ranking is disabled;
- whether local perks exist, what they do, price/renewal terms where applicable, and who receives the payment;
- local moderation policy and a route to report abuse.

The PSZ client should not imply that a community server is operated, endorsed or financially backed by PSZ merely because it appears in the browser. Provide a report path for impersonation, fraud, malware links, abusive server configuration and misleading purchase claims.

For any future paid local perk:
- clearly identify the seller and the exact server scope;
- disclose price, duration, renewal/cancellation, refund terms and what happens if the server closes or changes owner;
- do not imply the perk transfers to other servers or official modes;
- never request or collect Steam/Apple/Google passwords or payment credentials;
- use provider-authoritative transaction verification and idempotent grants if PSZ processes the transaction;
- define chargeback/refund handling and revoke only the affected local entitlement;
- review Apple/Google rules for every in-app promotion, link, purchase and unlock flow before shipping mobile builds.

### H. Required tests before enabling owner tools or community monetization

- A user cannot claim a server by changing its name, tags, IP metadata or Steam listing.
- Server A's owner/staff credential cannot read or modify Server B.
- A server-local ban affects only that server and cannot block official matches or unrelated community servers.
- A community owner cannot issue/revoke global sanctions or grant global cosmetics/currency.
- Removing an owner/staff role revokes effective access promptly, including active sessions/tokens.
- Ownership transfer requires proof and creates an immutable audit event.
- Forged, replayed, expired and cross-server admin requests are rejected.
- Local entitlement grants are idempotent, expire correctly and cannot be redeemed on another server.
- A community-server failure/closure does not corrupt PSZ global inventory, account state or official progression.
- Mobile store purchase flows, external links, refunds, regional eligibility and reviewer access are tested against current Apple/Google requirements.
- Custom gameplay servers are visibly labelled and excluded from official ranking/progression where their rules alter competitive balance.

### I. Audit conclusion and verification status

The inspected backend currently has a Steam-derived community directory and a separate official dedicated-server registry. It does not yet have community ownership verification, staff/permission management, local ban storage, community store, donation flow, paid perks or local entitlement ledger.

Valve's documentation confirms community-hosted dedicated servers are a supported hosting model, but the reviewed documentation does not settle every commercial paid-perk scenario. Apple and Google impose payment rules on digital access/features inside their mobile apps; the precise treatment of a third-party server owner's independent transaction depends on the actual purchase and app flow and needs review before launch.

**Recommendation:** launch community servers as independently hosted and locally moderated, but without an integrated community economy. Preserve strict server-local authority and keep official PSZ account commerce/global sanctions under developer control. Revisit donations or local cosmetics only after the exact business flow and storefront compliance are reviewed. No community monetization feature is implemented or approved by this audit.

**Verification performed:** inspected the current PR branch tree, community directory parser, official dedicated-server registry source and migration 014; reviewed the current official Valve Game Servers and dedicated-server distribution documentation, Apple App Store Review Guidelines, Google Play Payments policy and Steam Subscriber Agreement. No live community server, payment flow, store submission, Valve partner approval or legal opinion was tested or obtained.


## 12. Community-server ownership verification and web administration panel (2026-12-15)

### A. Current source findings

The current backend exposes the following application route families in `src/api-http-application.ts`:

- Steam ticket login: `POST /v1/auth/steam`
- Session lifecycle: `POST /v1/session/extend`, `/rotate`, `/revoke`
- Cookie CSRF bootstrap: `GET /v1/session/csrf`
- Platform account linking: `POST /v1/account-links/challenges` and completion route.

There are no community-server registration, ownership-claim, owner membership, staff role, server configuration, moderation, remote-action or owner dashboard routes in the current router/runtime.

The existing Steam login service verifies a Steam authentication ticket through the server-side Steam Web API and issues a PSZ session. **Do not assume this is already a browser Steam login flow.** Steam game-client authentication tickets and Steam OpenID web authentication are distinct protocols. A browser dashboard needs a separately designed and verified web sign-in flow, or another explicitly supported browser authentication method. Do not place a Publisher API key or server-side verifier secret in browser code.

The current community directory schema is sourced from Steam server discovery and contains public listing fields. It has no PSZ-issued community server ID, verified owner account, owner membership, staff roles, permissions, configuration revision or claim state. A public Steam server listing is discovery metadata, not an ownership credential.

The official `server_instances` table and `PostgresDedicatedServerRegistry.provision()` are for trusted PSZ orchestration of official instances. They must not be reused as a self-service community registration endpoint. The registry deliberately has no public provisioning route.

### B. Product boundary: two independent server control planes

Maintain two separate control planes:

1. **Community control plane:** self-service registration and management for independently hosted servers. A community owner pays and operates their own host, and receives authority only over their verified community server IDs.
2. **Official PSZ control plane:** private developer/hosting orchestration for official dedicated-server capacity, matchmaking allocation, official builds and global service operations. It is never exposed through the community owner panel.

A community server may appear in the public directory before its owner has claimed it. Its status should be shown as **Unclaimed / owner not verified** until the claim protocol succeeds. A listing must never become trusted merely because its display name contains a PSZ tag or the owner supplies a SteamID.

Steamworks documentation confirms that developers can allow the community to host dedicated servers and warns that distributing server files requires separate considerations. It does not define PSZ's own ownership-verification protocol or authorize a PSZ owner-dashboard design. Source: https://partner.steamgames.com/doc/features/multiplayer/game_servers

### C. Recommended server ownership claim protocol

Use an explicit challenge-response flow tied to both the authenticated PSZ account and the running dedicated-server process. The following is a proposed protocol, not implemented code:

1. **Start claim:** a user signs into the PSZ web dashboard and chooses "Register a community server". The backend creates a PSZ-issued pending `community_server_id` and a cryptographically random, single-use claim secret with a short expiry. Store only a verifier/hash of the secret.
2. **Configure the server process:** the operator places the claim secret in a server-side environment variable or protected secret store on the machine running the dedicated server. Never put it in a client build, public config, command-line argument visible to untrusted local users, public repository, server name, tags or browser JavaScript.
3. **Process proves control:** the running server process makes an outbound HTTPS claim request to PSZ using the secret. The backend verifies the challenge, expiry, one-time state and expected server protocol/build. Prefer a challenge bound to a server-generated key pair, so later server requests can use a rotatable per-server credential rather than the original claim secret.
4. **Verify platform server identity:** where Steam Game Server authentication/identity is used, validate the server's authenticated Steam game-server identity through the supported Steamworks server API path. Do not accept a caller-supplied SteamID string as proof. The claim challenge proves control of the process/configuration; platform verification ties it to the Steam server identity. These are separate checks.
5. **Finalize binding:** atomically consume the claim challenge and bind the verified server identity to the pending PSZ community server record. Reject replay, identity collision, expired challenge, already-claimed server and mismatched proof.
6. **Owner membership:** bind the authenticated canonical PSZ `account_id` as the initial owner. Record the evidence method, verification timestamp, claim event and policy version.
7. **Rotate and revoke:** issue a scoped server credential after claim; store only its verifier/hash where feasible. Support rotation, immediate revocation and re-claim/recovery without exposing the old raw secret.
8. **Ownership transfer:** require recent reauthentication and a fresh proof from the running server process. Require current-owner confirmation when the account is accessible; use a documented support recovery path otherwise. Keep an immutable transfer history. Never transfer ownership solely by changing Steam server name, IP or listing metadata.

Do not use IP address alone as ownership proof: hosts can be shared, dynamic or proxied. Do not use RCON as a public owner authentication protocol. If a later remote-console integration is unavoidable, isolate it behind a server-side agent, use scoped commands, rotate credentials, rate-limit and audit every action; never expose raw RCON credentials to the browser.

### D. Web panel sign-in and privileged-session requirements

The panel should use PSZ canonical account identity and the same account-link mapping as the game, but browser authentication must be designed explicitly:

- Steam OpenID web sign-in is a candidate for a Steam-first browser dashboard; validate the full OpenID response server-side and bind it to the canonical PSZ account. Do not treat a client-submitted SteamID or a return URL parameter as proof.
- The current game Steam-ticket endpoint is not automatically a drop-in OpenID callback. Implement and test a separate callback/session flow if Steam OpenID is selected.
- Require HTTPS, strict redirect allowlists, state/nonce binding, one-time callback validation, secure HttpOnly cookies, exact allowed origins, CSRF protection for cookie-authenticated mutations, session rotation and revocation.
- Require step-up verification for high-risk actions such as ownership transfer, changing the owner, granting/revoking owner-level roles, server credential rotation and deleting a server registration.
- Require MFA for privileged accounts before enabling owner tools. Prefer phishing-resistant passkeys/WebAuthn where supported; TOTP is a fallback option. Recovery must not silently downgrade security. The current backend has no MFA/passkey implementation, so this is a launch dependency, not an existing feature.
- Enforce authorization on the server for every API request and every specific `community_server_id`. UI hiding is not authorization. Default deny; apply least privilege; log security-sensitive authorization events.
- Do not let a session that once belonged to an owner retain access after the owner membership is revoked. Re-check current role and server status on every mutation; use short-lived cached authorization only with a documented invalidation bound.

Security references:
- OWASP Authorization Cheat Sheet: least privilege, deny by default and permission checks on every request: https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html
- OWASP MFA Cheat Sheet: MFA for privileged users, secure recovery and step-up for sensitive actions: https://cheatsheetseries.owasp.org/cheatsheets/Multifactor_Authentication_Cheat_Sheet.html

### E. Proposed role and permission model

Use explicit permission keys, not a single broad `admin=true` flag. Every membership is scoped to one `community_server_id`.

| Role | Example allowed permissions | Explicitly excluded |
|---|---|---|
| Owner | All community-panel permissions for that server; invite/revoke staff; transfer ownership; rotate server credentials; configure allowed settings; view that server's operational/audit data | Official fleet, global sanctions, global commerce, other community servers |
| Manager | Edit approved server settings; manage map rotation; view status; invite limited staff if owner explicitly grants it | Transfer ownership, rotate root credential, global actions, other servers |
| Moderator | Kick/mute/temporary server-local ban; review local reports | Change economy/settings, appoint staff, permanent ownership changes |
| Map/Events operator | Manage map/event rotation within an approved allowlist | Moderation, membership, credentials, purchases |
| Read-only operator | View status, public configuration and non-sensitive operational metrics | Any mutation, player private data, secrets |

Permissions should be stored as server-scoped grants with grantor, creation time, expiry where applicable and revocation time. Owner should be a unique active membership per server unless an explicitly designed organization/co-owner model is later approved. Prevent privilege escalation: staff cannot grant permissions they do not themselves possess, and no delegated role can grant owner/credential-management rights.

### F. Panel functions: initial and deferred scope

**Initial owner panel candidate (after the claim/auth foundation exists):**
- List only servers the current account owns or has delegated access to.
- Show verified server ID, Steam server identity, region, game build/version, map/mode, player count, last heartbeat/last seen and online/offline status.
- Edit a bounded allowlist of server metadata and configuration values.
- Manage map rotation and approved gameplay presets, with schema validation and configuration versioning.
- Invite/revoke staff with explicit role and permission preview.
- View local moderation history and submit a report to PSZ support.
- View a tamper-evident audit timeline of ownership, staff and configuration changes.
- Rotate/revoke the server credential and see the last successful heartbeat.

**Defer until a separate technical design exists:**
- Start/stop/restart, automatic updates and remote process control (requires a trusted host agent or hosting-provider adapter).
- Arbitrary console/RCON commands, shell access, file browsing or plugin installation.
- Server billing, subscriptions, donations, paid VIP, server shops and community currency.
- Global player inventory, PSZ wallet, Battle Pass, global sanctions or official matchmaking settings.
- Access to full player IP addresses, platform tokens, private account data or payment details.

A web panel cannot restart or update a server merely because the backend knows its Steam listing. Those actions require a real trusted server agent or hosting-provider integration, with per-server credentials and an explicit action allowlist. The current backend has neither.

### G. Configuration and command execution safety

- Define typed configuration schemas and server-build compatibility. Validate every field on the backend; never accept arbitrary JSON that the server interprets as console commands.
- Use an allowlist of changeable keys and bounded values. Reject unknown keys, oversized payloads, invalid enum values and unsupported build combinations.
- Store configuration revisions with actor, timestamp, reason, previous revision and new revision. Use optimistic concurrency/version checks so two admins cannot silently overwrite each other's edits.
- Apply changes as a signed/versioned desired configuration that the server process polls or receives over an authenticated outbound channel. The process reports the applied revision; dashboard state must distinguish **saved**, **delivered**, **applied** and **failed**.
- Support rollback to a previous valid revision. A failed config delivery must not mark the change as applied.
- Do not provide arbitrary shell commands, arbitrary executable paths, arbitrary URLs, unrestricted plugin uploads or SQL-like filters to panel users.
- Separate public listing metadata from private operational settings and server secrets. Never return raw credentials after initial issuance.

### H. Suggested future data model (do not implement until protocol is approved)

- `community_servers`: stable PSZ ID, verified Steam server identity where applicable, owner account, display metadata, lifecycle/claim status, build compatibility and timestamps.
- `community_server_claims`: pending claim ID, token verifier/hash, account ID, expiry, one-time consumed timestamp, proof method and attempt count.
- `community_server_memberships`: server ID, canonical account ID, role, grantor, created/revoked timestamps and optional expiry.
- `community_server_permission_grants`: server ID, account ID, permission key, grantor, expiry/revocation and policy version.
- `community_server_credentials`: server ID, public key/key ID, secret verifier or public-key fingerprint, created/rotated/revoked timestamps and last use; never plaintext reusable credentials.
- `community_server_config_revisions`: server ID, revision, schema/build version, validated config document, actor, reason and delivery/application status.
- `community_server_audit_events`: append-only actor/action/server/target/result/timestamp/correlation ID and redacted metadata.
- `community_server_reports`: user reports, moderation status, evidence references and review events, with access/retention policy.
- `community_server_rate_limits`: shared server/account/action limits for claims, staff invites, moderation and configuration writes.

Use foreign keys and uniqueness constraints for active ownership and provider identity. All membership and configuration mutations must be transactional and audited. Do not store raw claim tokens, server secrets, platform auth tickets or payment credentials.

### I. API boundary and test requirements

Future route families should be grouped and permission-checked centrally, for example:
- `POST /v1/community-server-claims` — create pending claim for authenticated owner.
- `POST /v1/community-server-claims/:id/complete` — server-process proof; not a browser-only claim.
- `GET /v1/community-servers` — list only the caller's authorized server memberships.
- `GET /v1/community-servers/:id` — server-scoped detail after authorization.
- `PATCH /v1/community-servers/:id/config` — validated, versioned allowlisted settings.
- `POST /v1/community-servers/:id/memberships` and `DELETE .../:accountId` — scoped staff grants/revocations.
- `POST /v1/community-servers/:id/credentials/rotate` — step-up protected rotation.
- `GET /v1/community-servers/:id/audit` — scoped, redacted audit history.

These are proposed route shapes only. Do not add them to the current API router until the claim protocol, role policy, web authentication and agent transport are approved.

Minimum automated tests:
- A Steam directory listing or spoofed SteamID alone cannot claim a server.
- A claim token is single-use, short-lived, bound to the requesting account and cannot be replayed or used for a different server.
- An unverified or mismatched Steam server identity cannot complete a claim.
- Two accounts racing to claim the same server cannot both become owner.
- An account cannot list, read or mutate another server by changing the path ID (IDOR test).
- A moderator cannot grant roles, change config, rotate credentials or act on another server.
- Revoked staff lose access on the next request; stale browser sessions do not preserve authorization.
- A stolen credential for Server A cannot authenticate as Server B or call official provisioning.
- CSRF, wrong Origin, invalid OpenID state, replayed callback, expired session and missing step-up are rejected.
- Unknown config keys, shell metacharacters, oversized payloads and unsupported values are rejected; no command injection is possible.
- Concurrent config edits detect stale revisions; rollback restores only a previously validated revision.
- Audit events are written for successful and denied sensitive operations without logging tokens or secrets.
- Database, permission-store or authorization-service failure denies privileged mutations rather than granting access.

### J. Audit conclusion and verification status

The inspected code confirms that the current API router handles Steam ticket login, session lifecycle, CSRF bootstrap and account linking only. The runtime composes no community owner, claim, role, configuration, moderation or audit services. The public server directory has no verified ownership model. The official dedicated-server registry is intentionally private and must remain separate.

**Recommendation:** design the owner panel as a separate community control plane, with a verified process-based server claim, browser-specific sign-in, mandatory MFA/step-up for privileged actions, server-scoped RBAC and a typed configuration channel. Start with read-only status and safe configuration; defer remote process control and all community payments until a trusted agent/provider integration and separate policy review exist.

**Verification performed:** direct inspection of `src/api-http-application.ts`, `src/postgres-api-runtime.ts`, `src/session-service.ts`, `src/directory.ts`, `src/dedicated-server-registry.ts`, migration `014`, and architecture documents `018` and `026`; review of official Steam Game Servers documentation and OWASP Authorization/MFA guidance. No owner dashboard, browser OpenID flow, MFA, claim protocol, hosting agent, live server claim or role-based API was implemented or tested.


## 13. Community Server Control Plane — agent, desired state, command delivery and failure model (2026-12-15)

**Status:** architecture proposal only. This section does not add routes, migrations, an agent binary, a UE plugin, provider integration or production operations.

### A. Decision and scope boundary

The Community Server Control Plane (CSCP) is a management plane for independently hosted community servers. It is not the official PSZ matchmaker, official fleet allocator, game simulation authority or a remote desktop/RCON replacement.

Keep four responsibilities separate:

1. **Web panel:** authenticates a human operator and authorizes a server-scoped action.
2. **Community Control API:** validates policy, persists desired state and commands, issues server-scoped delivery work and records acknowledgements.
3. **Community Server Agent (CSA):** optional small process installed by the community operator; initiates outbound connections, authenticates as one registered server, retrieves only work addressed to it, validates it and reports results.
4. **Unreal Dedicated Server (game process):** remains authoritative for gameplay. It receives only explicitly supported runtime configuration through a narrow local interface; it does not trust panel users or arbitrary backend JSON.

The official PSZ control plane remains separate and private. A community agent credential must never authenticate to official provisioning, official matchmaking, global sanctions, commerce or another community server.

**Stop/go recommendation:** do not build the CSA or new control-plane routes until a UE 5.8 dedicated-server prototype and a hosting/operations decision demonstrate that Steam/provider-native management is insufficient. A community panel can begin as read-only metadata/status only after ownership and browser authentication are solved. This follows the earlier recommendation not to duplicate provider lifecycle functions.

### B. Trust boundaries and data flow

Use an outbound-only agent model for the first design:

- The agent makes HTTPS requests to a fixed PSZ API hostname. The backend does not open inbound connections to a community host.
- No inbound management port, public RCON, SSH tunnel, shell, file browser, arbitrary executable or arbitrary URL is exposed by PSZ.
- The operator's firewall needs only outbound connectivity to the documented PSZ endpoint and whatever ports the game server itself requires.
- The agent authenticates as exactly one community server ID; every API query and response is scoped to that identity.
- The human panel session and agent credential are different principals with different permissions and token lifetimes.
- A server's public IP, DNS name, Steam listing or claimed display name is metadata, not an authentication factor.
- The game traffic/data plane is separate from the management/control plane. A control-plane outage must not silently transfer gameplay authority to a client or make the server accept unverified commands.

This is consistent with NIST SP 800-207's principle that network location alone does not establish trust and its distinction between control-plane and data-plane communications. References: https://csrc.nist.gov/pubs/sp/800/207/final and https://nvlpubs.nist.gov/nistpubs/specialpublications/NIST.SP.800-207.pdf

### C. Component deployment options

Do not assume an embedded UE plugin is the right first implementation.

| Option | Advantages | Risks / limitations | Decision |
|---|---|---|---|
| External CSA sidecar/service | Independent update lifecycle; can restart independently of UE; can use OS secret store and durable local queue | Must communicate with UE process through a narrow local IPC contract; packaging/service installation differs by OS | **Preferred prototype candidate** if agent is proven necessary |
| UE server module/plugin | Direct access to game state and runtime config hooks; fewer moving parts | Ties control-plane networking and credential handling to the game process; UE/plugin compatibility and dedicated-server packaging need testing | Consider only if a required operation cannot be exposed safely through IPC |
| Hosting-provider API adapter | Provider already owns process lifecycle, health and allocation; no host-installed PSZ agent for those capabilities | Vendor-specific APIs and permissions; does not automatically solve community self-hosting | Prefer for provider-owned lifecycle operations |
| Direct inbound backend-to-server calls | Superficially simple | Requires exposed ports, inbound firewall/NAT handling, host attack surface and credential distribution | **Reject** |

The CSA must not be a general-purpose privileged daemon. If it runs under a service account, that account should have only the filesystem, process and network permissions needed for the explicitly approved functions. It must not run as root/Administrator merely for convenience.

### D. Enrollment and server identity lifecycle

Use asymmetric per-installation identity rather than a shared fleet secret:

1. An authenticated owner creates a pending community server claim through the panel. The existing section 12 process-claim protocol remains the starting point.
2. On first start, CSA generates a unique key pair locally. The private key remains on that host, protected by OS file permissions or an available platform secret store; it is never uploaded.
3. CSA submits the public key and one-time claim proof over HTTPS. The backend validates claim expiry, account binding, server identity evidence and one-time use.
4. The backend binds the public-key fingerprint to one community server ID and issues a server-specific credential/certificate or accepts signed requests using the registered public key. Do not issue a universal agent API key.
5. Every request includes server ID, key ID, request timestamp, unique request ID and signature over the canonical method/path/body digest. The server checks key status, signature, time window, request replay and server scope.
6. Key rotation requires proof from the currently registered agent key plus an owner-authorized workflow; emergency revocation is immediate. Recovery requires a fresh claim proof and owner reauthentication. Never silently accept a new key because the IP changed.
7. Uninstall/reinstall must not automatically inherit a server identity from copied public config. A new installation must prove control and perform a deliberate re-enrollment or secure key restore.

Transport baseline: TLS with normal certificate validation is mandatory. Mutual TLS is a candidate if the chosen deployment/runtime supports manageable per-server certificates and rotation; it is not assumed to be available in every community host environment. Application-level request signing provides explicit server identity and replay controls even when TLS client certificates are not selected. Do not invent a custom cryptographic primitive: use a maintained, reviewed signing library and standard algorithms after implementation review.

### E. Agent communication pattern

**Preferred initial protocol: bounded HTTPS polling / long polling**, not a permanent inbound callback or a bespoke message broker.

Proposed route families (not current routes):
- POST /v1/community-agent/heartbeat — agent reports health and current observed state.
- POST /v1/community-agent/work/poll — agent asks for a bounded batch of work for its own server ID; the API returns only eligible, unexpired work.
- POST /v1/community-agent/work/:workId/ack — agent reports accepted/rejected/started/applied/failed with a structured result.
- GET /v1/community-agent/config — optional conditional fetch of the latest desired configuration revision using an ETag/revision cursor.
- POST /v1/community-agent/config/:revision/report — agent reports validated/applied/failed state for that exact revision.

The agent must not send a client-supplied server ID that overrides the identity bound to its credential.

Polling rules:
- Use bounded response sizes and a maximum work batch of one or a small fixed number; no unbounded queue drain.
- Use server-side rate limits, request deadlines, exponential backoff with jitter and a maximum backoff. Respect Retry-After for overload/maintenance.
- Use an ETag or monotonically increasing cursor for config reads; repeated polls must not create duplicate commands.
- If a persistent connection is considered later, it must preserve the same authentication, per-server scoping, replay handling and bounded-message rules. It must not become a reason to expose an inbound port on the community host.
- Agent clock drift must not be the only expiry defense. Backend-issued expiry and server-side receipt state are authoritative; reject stale signed requests outside a documented skew window.
- A network timeout after command delivery is an **unknown outcome**, not proof of failure. The agent must safely retry the same work ID and the server must deduplicate it.

### F. Command envelope and execution policy

Every future work item should be a typed, versioned envelope. Illustrative logical fields:

- work_id: globally unique opaque identifier.
- community_server_id: exact target server.
- kind: enum from a closed allowlist, never a free-form command string.
- schema_version: command payload schema version.
- issued_at and expires_at: bounded validity.
- desired_revision: required for configuration work.
- idempotency_key: stable across retries.
- payload: strictly validated fields for that command kind.
- policy_version: policy used to authorize issuance.
- signature or authenticated transport envelope: integrity and origin proof.

Initial allowed work should be intentionally narrow:
- fetch/report server status;
- validate and apply a known configuration revision;
- request a safe map-rotation update only if the game server explicitly supports it;
- request graceful shutdown only after a later lifecycle design proves how it is supervised and what happens to active players.

Defer or reject:
- shell/PowerShell/Bash commands;
- arbitrary console/RCON text;
- arbitrary file read/write/delete or path selection;
- arbitrary plugin/mod download or execution;
- arbitrary URL fetch, webhook target or package repository;
- database queries, host user management, firewall changes or OS updates;
- start/stop/restart/upgrade until a hosting provider or narrowly scoped supervisor integration is selected and tested.

The agent must validate the command kind, payload schema, target ID, expiry, revision and local capability before execution. Unknown command kinds and newer unsupported schema versions fail closed. The panel must display the precise state rather than implying success when only a command was queued.

### G. Desired-state configuration reconciliation

Treat configuration as **desired state versus observed/applied state**, not as a stream of arbitrary imperative console commands.

1. Owner edits an allowlisted setting in the panel.
2. API authenticates the user, checks server-scoped permission, validates the schema and checks If-Match/expected revision to prevent stale overwrite.
3. API writes an immutable config revision and audit event in one transaction.
4. CSA fetches the new revision, verifies authenticity, target server, build compatibility, schema version and local constraints.
5. CSA stages the configuration and asks the UE server's narrow local IPC/interface to validate and apply supported live fields. If the field requires restart, mark it restart_required; do not silently restart.
6. UE process reports the revision it actually applied. CSA reports the result for the exact revision.
7. Backend records delivery and application separately. Dashboard exposes saved, queued, delivered, validated, applied, restart_required, failed, superseded or unknown as distinct states.
8. Rollback creates a new revision copied from a previously valid revision; it does not rewrite history or delete the failed revision.

The controller should converge toward the latest valid desired revision. If revision 12 is superseded by revision 13 before delivery, the agent may skip 12 if it has not begun applying it, but must report the skip/supersession. Never apply revisions out of order. The API should preserve history and the current desired revision; the agent reports the last observed applied revision.

This desired-versus-observed control loop is analogous to the controller pattern described in Kubernetes documentation; that is a design reference, not a requirement to deploy Kubernetes or Agones for community servers. References: https://kubernetes.io/docs/concepts/architecture/controller/ and https://kubernetes.io/docs/concepts/extend-kubernetes/operator/

### H. Heartbeat and health model

Heartbeat is telemetry, not proof that gameplay is healthy or cheat-free.

Minimum fields:
- registered server ID and agent key ID;
- monotonically increasing heartbeat sequence;
- agent version and protocol version;
- UE server process status and game build identifier;
- map/mode identifiers from a bounded known set;
- current/max player count with capacity bounds;
- last applied config revision;
- process uptime and last successful game-process check;
- coarse health state and bounded diagnostic code.

Do not send player passwords, Steam tickets, session tokens, full player IPs, arbitrary environment variables, host file paths or raw process command lines.

Backend state should distinguish:
- online: recent authenticated heartbeat and process health signal;
- degraded: authenticated agent present but game process/config/health check reports a problem;
- offline: heartbeat has exceeded a future configured threshold;
- unclaimed / revoked: enrollment or credential state does not permit management.

Do not choose a fixed heartbeat interval or offline threshold from guesswork. Determine them from expected hosting conditions, API cost, false-offline tolerance and measured network behavior in the prototype. Heartbeat sequence must be monotonic per key; replayed or regressing sequence numbers are rejected. The last accepted sequence and timestamp must be stored atomically.

### I. Reliability, idempotency and failure behavior

| Failure | Required behavior |
|---|---|
| Backend/API unavailable | Agent keeps game server running; no fail-open authorization or unsafe fallback; retries with bounded backoff |
| Agent process stops | UE game server continues; panel reports stale agent/unknown status after configured threshold |
| UE process crashes | CSA reports process failure if it remains alive; no automatic restart until a separately approved supervisor policy exists |
| Duplicate work delivery | Same work ID/idempotency key returns prior result; no duplicate side effect |
| Timeout after apply | Agent queries/reports same work ID and applied revision; does not blindly repeat a non-idempotent action |
| Config schema mismatch | Reject and report supported schema/build; keep last known-good config |
| Invalid signature / wrong target / expired work | Reject, record security event, do not execute |
| Credential revoked | Reject future management requests; agent stops polling and shows re-enrollment required |
| Database unavailable | No privileged action is acknowledged as persisted; return retryable failure |
| Agent upgrade failure | Keep previous verified agent version and recover; never run an unsigned update |
| Clock drift | Use bounded server time checks and replay store; surface clock warning without accepting expired commands |

No control-plane outage may cause the community server to stop accepting normal gameplay traffic by default. The control plane is operational management, not a runtime dependency for each shot, movement update or damage calculation.

### J. Agent update and software supply chain

Agent self-update is a separate privileged feature and must not be bundled into the first prototype.

If introduced later:
- publish signed release manifests and artifacts;
- verify signatures against a trust root embedded in the installed agent;
- pin approved update origins; do not accept arbitrary download URLs from panel payloads;
- verify version, platform, architecture, hash and minimum compatible protocol;
- use staged rollout/canary groups and rollback;
- retain the previous known-good binary;
- prevent downgrade to a known-vulnerable version except through an explicit recovery procedure;
- record requested, downloaded, verified, installed and running versions separately;
- never update the UE game server executable through a generic agent command. Game build rollout belongs to the selected hosting/deployment system.

### K. Proposed additional data model

In addition to section 12's ownership and panel tables, only if the CSA design is approved:

- community_server_agent_keys: server ID, key ID, public key/fingerprint, status, created/rotated/revoked timestamps, last accepted sequence and last use.
- community_server_agent_sessions (optional): short-lived session/certificate metadata; no long-lived plaintext bearer secrets.
- community_server_heartbeats: server ID, key ID, sequence, received timestamp, bounded health fields and protocol version.
- community_server_desired_configs: server ID, current desired revision pointer and schema/build compatibility.
- community_server_config_revisions: immutable validated revision, author, reason, schema version, payload hash and timestamps.
- community_server_work_items: work ID, server ID, kind, payload, idempotency key, issued/expiry times, state and attempt count.
- community_server_work_results: work ID, agent key ID, accepted/started/finished timestamps, result code and redacted bounded details.
- community_server_agent_versions: installed version, supported protocol range, update status and rollout cohort.
- community_server_security_events: key rotation/revocation, replay, invalid signature, wrong-server request, claim recovery and policy denial.

Use uniqueness constraints for server/key ID, server/heartbeat sequence, work ID and server/idempotency key. Keep heartbeat retention bounded/aggregated; keep security/audit records under a documented retention policy. Never log private keys, claim secrets, full auth headers or signed payloads containing credentials.

### L. API authorization, resource limits and abuse controls

- Authenticate the agent before reading server state or queueing work; bind identity to a server record server-side.
- Authorize every object access against the authenticated server ID and every human action against current server-scoped membership/permission.
- Apply per-server, per-key, per-account and global limits to polling, heartbeat, claim attempts, config writes and moderation operations.
- Cap request/response body sizes, queue depth, outstanding work, heartbeat metadata cardinality and diagnostic text length.
- Apply timeouts and circuit breakers to provider calls; set spending alerts/quotas for any API or infrastructure operation that can incur per-request cost.
- Do not let a community owner select arbitrary callback URLs, which could create SSRF paths.
- Separate public directory data from private operational telemetry.
- Redact secrets and sensitive player data in logs and panel output.
- Keep a versioned inventory of public routes and supported agent protocol versions; retire old protocol versions deliberately.

These controls address OWASP API risks including broken object/function-level authorization, unrestricted resource consumption, SSRF, security misconfiguration and unsafe API consumption. Reference: https://owasp.org/API-Security/editions/2023/en/0x11-t10/

### M. Minimum verification matrix before implementation approval

**Identity and enrollment**
- Claim replay, expiry, wrong account, wrong server, duplicate claim and two-owner race.
- Private key never leaves host; copied public config cannot impersonate an agent without private key.
- Key rotation, emergency revocation, reinstall recovery and revoked-key rejection.
- Agent A cannot read or mutate server B or call official PSZ endpoints.

**Transport and command integrity**
- Invalid TLS certificate, invalid signature, modified body, wrong method/path, replayed request ID, stale timestamp and regressing sequence.
- Unknown command, unknown schema, wrong target, expired work, oversized payload and malformed JSON.
- Duplicate delivery and timeout-after-side-effect produce exactly one logical result.
- Queue flooding, poll amplification, heartbeat flooding and expensive diagnostic payloads are rate-limited.

**Configuration**
- Unknown key, wrong type, out-of-range value, unsupported build, stale expected revision and concurrent edits.
- Revision ordering, supersession, rollback, failed apply and restart-required behavior.
- UE process crash during apply leaves last known-good config and reports unknown/failed rather than false success.
- Panel distinguishes saved/delivered/applied/failed.

**Availability and operations**
- Backend outage, database outage, agent crash, game-process crash, DNS failure, network partition, disk full and clock drift.
- Control-plane failure does not stop normal game simulation.
- Agent update tampering, invalid signature, downgrade and interrupted update preserve last known-good agent.
- Audit trail records sensitive operations and denials without secrets.

**Authorization**
- IDOR across server IDs; moderator/manager cannot invoke owner-only actions.
- Revoked member loses access immediately within the documented authorization cache bound.
- A community credential cannot access official registry, match allocation, global sanctions, commerce or another community server.

### N. Implementation sequence and explicit stop gates

1. **Research/prototype gate:** confirm Steam/provider-native server management does not already cover the intended community UX; test Linux UE 5.8 Dedicated Server packaging and the chosen server identity mechanism.
2. **Protocol proof:** create a local mock agent/client that can enroll, heartbeat, poll and acknowledge one harmless test work item. No production credentials and no host process-control permissions.
3. **Security review:** threat model, key lifecycle, replay/idempotency, route authorization and abuse limits reviewed before enabling owner actions.
4. **Read-only pilot:** status and heartbeat only on an isolated test server; no remote configuration or process actions.
5. **Configuration pilot:** one harmless allowlisted setting with revision/ack/rollback and explicit UE 5.8 server-side apply hook.
6. **Limited community beta:** only after installation, upgrade, recovery, support, privacy/retention and operational monitoring are documented.
7. **Lifecycle control:** start/stop/restart/upgrade only through a separately selected provider adapter or tightly scoped host supervisor, with an independent design and test plan.

Do not add a custom agent just to make the architecture look complete. If Steamworks or the selected hosting provider supplies reliable status/configuration/lifecycle functions, integrate that capability and omit the redundant CSA feature.

### O. Current implementation status and conclusion

At the time of this audit, the repository still has no community server claim API, owner dashboard API, CSA binary/service, agent key registry, heartbeat endpoint for community agents, work queue, config desired-state API, UE local IPC interface, agent update service or provider adapter for community lifecycle management. The existing official dedicated-server registry/heartbeat domain model is not a community agent implementation and must not be relabeled as one.

**Recommended target:** a small outbound-only community agent with per-server asymmetric identity, HTTPS polling, typed allowlisted work, immutable desired-config revisions, idempotent acknowledgements and a fail-safe failure model. Keep gameplay fully operational if the management plane is down. Keep official PSZ orchestration and community self-service control planes isolated.

**Verification performed:** source audit context from sections 11–12; reviewed NIST SP 800-207, OWASP API Security Top 10 (2023), and Kubernetes controller/operator pattern documentation. No agent, UE 5.8 build, live community server, TLS/mTLS deployment, key rotation, command delivery or provider operation was implemented or tested.

## 14. Steamworks native community-server capabilities — reuse boundary and remaining PSZ responsibilities (2026-12-15)

**Status:** documentation/source research only. No Steamworks SDK integration, Web API request, AppID configuration, publisher key, dedicated server or live community listing was created or tested.

### A. Executive finding

Valve's Steamworks documentation explicitly describes Steam Game Servers as suitable for dedicated servers hosted either by the developer or by the community. Steam provides a native game-server API, a unified server browser, server-query interfaces and a Web API for managing persistent Steam Game Server accounts.

**Decision:** PSZ should use Steamworks for Steam-native server identity, listing/discovery, query metadata and Steam login-token lifecycle where the final Steam deployment requires them. PSZ should not rebuild those mechanisms without a demonstrated gap.

Steamworks does **not**, in the reviewed interfaces, provide the complete PSZ community administration product: PSZ ownership claims, canonical PSZ owner/staff roles, per-server permissions, PSZ moderation history, PSZ-specific config revision approval/rollback, a cross-platform web panel, or a generic safe remote process/configuration control plane. These remain PSZ responsibilities if they are product requirements.

Primary references:
- https://partner.steamgames.com/doc/features/multiplayer/game_servers
- https://partner.steamgames.com/doc/api/ISteamGameServer
- https://partner.steamgames.com/doc/api/ISteamMatchmakingServers
- https://partner.steamgames.com/doc/webapi/IGameServersService
- https://partner.steamgames.com/doc/sdk/api

### B. Capability-by-capability audit

| Capability | Steamworks support found | PSZ decision |
|---|---|---|
| Community-hosted dedicated servers | Steam Game Servers documentation explicitly supports community hosting | Use Steam distribution/authentication path where applicable; PSZ still defines its community policy |
| Server registration/listing | Game server API logs server into Steam's master/server-browser ecosystem | Do not build a second Steam master-server directory |
| Server browser data | ISteamMatchmakingServers exposes server-list queries and per-server details | Use Steam results for Steam client discovery; PSZ web directory may consume/snapshot permitted data only if its terms and technical path are confirmed |
| Server query metadata | ISteamGameServer exposes server name, map, tags, game data, region, player limits, password flag and rules key/value data | Publish standard discoverability metadata from the UE dedicated server |
| Player/server query | Server browser APIs support server details and separate ping/player/rules queries | Use native query where available; don't duplicate basic public query fields in a custom agent |
| Favorites | Steam client APIs expose favorite server count/get/add/remove | Use Steam favorites for Steam-client user preference; PSZ cross-platform favorites would be a separate product feature |
| Persistent game-server account | IGameServersService supports create/list/memo/reset token/delete and public account/token queries | Use only through trusted publisher-side backend workflows if needed; never expose publisher Web API key to server owners or game clients |
| Server process start/stop/restart | No generic host process supervisor or arbitrary community-host lifecycle API identified in these reviewed interfaces | Not provided by the documented interfaces; provider/host supervisor would be separate |
| Server config editor/version history | No generic PSZ config schema, revision store, approval workflow or rollback interface identified | PSZ feature only if required; use a narrow game-specific config layer |
| Community ownership and staff roles | No PSZ community owner claim or custom role/permission model identified | PSZ responsibility |
| Server-local bans/moderation workflow | Steam authentication and server APIs are not a replacement for PSZ's server-local sanction records, evidence, audit and appeal workflow | PSZ responsibility if these features are offered |
| Cross-platform web admin panel | Steam server browser/account APIs do not themselves constitute a PSZ-branded web admin panel | PSZ web panel remains separate |
| Generic command execution | No safe generic remote shell/RCON/command execution facility identified | Do not implement arbitrary remote commands |

### C. Native Steam server identity and login tokens

The reviewed IGameServersService exposes these publisher-authenticated methods:

- GetAccountList: lists game-server accounts and their login tokens.
- CreateAccount: creates a persistent game-server account for an AppID.
- SetMemo: updates an administrative memo associated with an account.
- ResetLoginToken: generates a new login token for a specified game-server account.
- DeleteAccount: deletes a game-server account.
- GetAccountPublicInfo and QueryLoginToken: retrieve public account information or query a token's status.
- GetServerSteamIDsByIP and GetServerIPsBySteamID: map server IPs and Steam server IDs.

ISteamGameServer LogOn(token) logs a server into a persistent game-server account; LogOnAnonymous() is also available. The server API exposes connection callbacks and server status such as logged-on/secure state.

**Security boundary:** these are Steam game-server account credentials and publisher Web API operations. They are not the proposed PSZ CSA asymmetric key, not a PSZ community ownership claim and not a safe substitute for PSZ server-scoped authorization. Publisher Web API keys must remain server-side in a trusted backend secret store. A community owner must not receive a publisher key merely to register their own server.

A Steam server SteamID can be useful as one external identifier in a PSZ community-server record. It must not become the sole PSZ ownership proof: possession of an IP address, public listing, SteamID string or copied server metadata does not prove that a particular PSZ account controls the running process.

### D. Native discovery and metadata

Valve's Game Servers overview says the Steam client and Steam Overlay can show the unified server browser and that ISteamMatchmakingServers provides access to the same server-browser data.

The ISteamGameServer API includes setters for:
- server name and map name;
- game description, product and version;
- game tags and game data for filtering;
- region;
- current/max player counts and bot player count;
- password-protected state;
- rules key/value pairs;
- heartbeat interval and restart-request status.

ISteamMatchmakingServers exposes asynchronous server-list queries and per-server details, and provides separate query operations such as ping, player details and server rules. Callers must handle callbacks and release/cancel query handles correctly.

**PSZ implementation implication:** the UE dedicated server should publish accurate metadata through the Steam Game Server API. PSZ's own browser should prefer Steam's server discovery/query mechanism for Steam-listed community servers, rather than introduce a duplicate master-server registration system. If a PSZ web directory or mobile client needs additional fields, keep those fields in a PSZ-owned overlay keyed by a verified server identity; do not claim that Steam's browser API supplies arbitrary PSZ metadata.

**Important limitation:** Steam's browser listing is not a PSZ ownership registry. A listed server is discoverable; that does not prove that the listing has been claimed by a PSZ owner, that its owner has verified authority over the running process, or that its displayed configuration is approved by PSZ.

### E. What Steamworks does not remove from the PSZ design

Keep these PSZ functions, subject to product approval:

1. PSZ server identity: stable PS-xxxxx community server ID and mapping to Steam Game Server SteamID/AppID.
2. Ownership claim: one-time challenge bound to the running server process and the authenticated PSZ account; Steam public listing/IP alone is insufficient.
3. Staff roles: owner, manager, moderator, map/event operator and read-only permissions scoped to one PSZ community server.
4. Local moderation: server-specific bans/kicks/mutes, audit trail, report/evidence retention and appeals workflow. Community sanctions must not silently become global PSZ sanctions.
5. PSZ-specific configuration: typed allowlist, revision history, compatibility validation and rollback only for fields the UE server explicitly supports.
6. Cross-platform web panel: PSZ login/session, CSRF protection, authorization checks and responsive administration UI.
7. Optional agent/provider integration: only for capabilities Steam does not provide and only after a prototype proves a need.

### F. Revised architecture — remove duplicate work

**Steam-native layer (reuse):**
- Steam Game Server identity/login and server listing.
- Steam master/server-browser registration and discovery.
- Standard server query metadata, rules, ping/player information.
- Steam favorites inside the Steam client.
- Steam game-server account token lifecycle through trusted publisher backend operations, if required by the chosen server distribution model.

**PSZ application layer (build only if required):**
- community_server_id and PSZ ownership/claim state.
- PSZ account ownership and staff membership/permissions.
- Server-local moderation and audit.
- PSZ-specific config revisions and safe apply/rollback.
- PSZ web panel and cross-platform directory enrichment.
- Narrow, outbound-only CSA only where Steam/provider capabilities demonstrably cannot satisfy a required operation.

**Hosting/provider layer (separate):**
- VM/container allocation, compute billing, process supervision, start/stop/restart, autoscaling, host patching and game build rollout.
- Steam's server browser and game-server account APIs do not supply those compute operations.

### G. Revised recommendation on the Community Server Agent

Section 13 proposed an optional CSA. This audit narrows that proposal:

- Do not build an agent for server discovery, listing, name/map/tags/player count, ping, player details or server rules when Steamworks query APIs cover the required Steam experience.
- Do not use an agent merely to duplicate Steam login-token account management; keep publisher-side account operations in the trusted backend.
- Do not create a persistent agent heartbeat solely to show Steam-listed server presence if Steam listing/query freshness is sufficient for the UI. A PSZ agent heartbeat may still be justified for PSZ-only health, config-application acknowledgements or verified ownership proof, but only after a concrete requirement and prototype.
- Do not build remote start/stop/restart in CSA unless a separate provider or tightly scoped local supervisor integration is selected.
- If no required PSZ-only control-plane feature survives the prototype, remove the CSA from the initial launch scope entirely. Keep the design as a deferred extension, not a launch dependency.

### H. Steam account and token handling requirements

- Keep Steam Publisher Web API keys exclusively in backend secret storage; never ship them in UE clients, server packages, browser JavaScript, public config or community panel HTML.
- Keep individual game-server login tokens on the server that needs them; do not place them in logs, URLs, analytics, crash reports or support tickets.
- Treat ResetLoginToken as a credential rotation operation with an explicit owner/operator runbook and recovery path. Do not rotate tokens automatically on transient Steam outages.
- Separate Steam Game Server account lifecycle from PSZ community ownership lifecycle. Deleting/revoking a PSZ claim must not unexpectedly delete a Steam account unless an explicit, separately authorized lifecycle action requires it.
- Store only the Steam server identifiers and the minimum verification metadata PSZ needs; do not persist plaintext Steam login tokens in PSZ tables.
- Test Steam server login failure, token rotation, Steam outage, duplicate server identity, account deletion and server re-enrollment before production use.

### I. UE 5.8 integration and verification gates

The documentation confirms the Steamworks API surface, not that the current Plague-Strike Zombie UE 5.8 project has a working integration. Required future tests:

1. Build a Linux UE 5.8 Dedicated Server and initialize the Steam Game Server API in the server process.
2. Verify the selected login mode (persistent token versus anonymous) and the exact AppID/product/version configuration in a Steam test environment.
3. Verify registration/listing and removal/offline behavior in the Steam server browser.
4. Verify name, map, tags, game data, region, player count, password flag and rules are correctly reflected by query clients.
5. Verify ISteamMatchmakingServers list, ping, player and rules callbacks, cancellation and handle release.
6. Verify token rotation and server recovery without exposing credentials.
7. Verify Windows Steam client discovery and direct join; separately verify Android/iOS clients can use the selected non-Steam transport and PSZ directory path. Steam browser APIs do not by themselves prove a mobile discovery or cross-platform join design.
8. Confirm any use of Steam Web API methods is permitted for the partner account, uses the correct key type/permissions and follows Valve's current API policy.

Until these tests are run, mark UE integration and live Steam behavior **not tested**.

### J. Final scope decision

**Keep:** Steam Game Server API integration, Steam-native server browser/query, correct server metadata publication, and secure publisher-side game-server token operations where required.

**Build separately:** PSZ ownership/claim, roles, server-local moderation/audit, optional PSZ-specific config management, and a web panel.

**Defer:** CSA heartbeat/work queue/config delivery until the UE prototype demonstrates a Steamworks gap.

**Reject:** duplicate Steam master-server discovery, a custom Steam server-listing protocol, publisher-key exposure to community owners, and generic remote shell/RCON execution.

This is a capability boundary based on the official Steamworks interfaces reviewed above. It is not a claim that every Valve partner permission, Steam Web API method, AppID configuration or UE 5.8 integration has been tested or approved for Plague-Strike Zombie.


## 15. Unreal Engine 5.8 + Steamworks Dedicated Server integration audit

**Date:** 2026-12-15  
**Status:** official-documentation audit and implementation boundary only. No UE project build, Steam SDK integration, AppID test, Linux server binary, Steam listing test, or live authentication test has been performed.

### A. What is confirmed specifically for UE 5.8

- Epic's UE 5.8 API reference lists `OnlineSubsystemSteam` as an engine plugin, located at `/Engine/Plugins/Online/OnlineSubsystemSteam/`, with module build rules and Steam-specific classes/interfaces. This is direct UE 5.8 evidence that the Steam Online Subsystem plugin is part of that engine version's documented API surface.
- The 5.8 API reference lists Steam identity, session, auth, encrypted application ticket, ping, achievements, friends, presence, purchase, cloud, voice and server-login-related types. It does not, by itself, prove that every interface works in the exact Linux Dedicated Server + Windows/Android/iOS topology required by PSZ.
- Epic's detailed Online Subsystem Steam setup page currently surfaced in this research is versioned 5.9, not 5.8. Its configuration examples and detailed behavior are useful implementation leads, but must not be silently represented as verified 5.8 behavior. Re-check the corresponding 5.8 plugin source and test it when the UE project/PC exists.
- Epic's 5.8 UBT target reference confirms the `Server` target type exists and describes it as a game build without client code. Epic's dedicated-server walkthrough currently surfaced is 5.9 and requires a source engine build for its Lyra workflow. Treat exact 5.8 build steps and Linux packaging as a future pinned-version build gate.

### B. Engine functionality to reuse rather than rewrite

| UE/Steam layer | What it already supplies | PSZ consequence |
|---|---|---|
| Unreal Dedicated Server target | Separate server build target; server-authoritative client/server replication model | Build PSZ's authoritative gameplay as a UE Server target. Do not write a custom game networking stack. |
| UE replication / NetDriver abstraction | Unreal owns actor replication and the network driver interface | Keep gameplay replication in Unreal. Select/configure a compatible transport per platform; do not duplicate UE replication with custom socket gameplay messages. |
| Online Subsystem Steam (OSS Steam) | Steam platform subsystem and Steam-facing interfaces; 5.8 API reference confirms plugin/module presence | Use as the first Steam PC integration candidate. Wrap it behind PSZ interfaces so mobile does not depend on Steam OSS. |
| OSS Steam sessions / server discovery | Epic's detailed Steam guide describes Sessions, Lobbies and dedicated-server configuration; server and lobby are distinct concepts | Evaluate Steam native discovery/query for community servers. Do not treat a lobby as the authoritative match server or a compute allocator. |
| SteamAuth packet handler | Epic's Steam guide describes SteamAuth authentication for joining players and access to Steam-auth functionality | Prototype it for Steam client-to-dedicated-server authentication. Do not assume it replaces PSZ match-roster authorization, global sanctions or canonical cross-platform identity. |
| Steam Game Server API | Valve provides server initialization, persistent/anonymous login, server identity, metadata, heartbeat/listing and player authentication interfaces | Prefer UE's supported Steam OSS integration where it covers the needed flow. Use raw Steamworks calls only for a demonstrated missing interface, not by default. |
| Steam Sockets | UE plugin/net driver using Steam networking layer; documented platform scope is Windows/macOS/Linux | Optional PC transport candidate only. It is not the common transport for Android/iOS. |

### C. Important boundary: Steam OSS versus raw Steam Game Server API

The two are related but not interchangeable implementation choices:

1. **OSS Steam path:** Unreal's platform abstraction exposes Steam functionality through UE interfaces. Epic documents a Steam net driver, session/lobby setup, dedicated-server configuration and SteamAuth packet-handler path. This is the preferred first prototype because it integrates with UE's existing online interfaces.
2. **Raw Steamworks path:** Valve's `ISteamGameServer` API exposes lower-level server operations such as `InitGameServer`, `LogOn` / `LogOnAnonymous`, `SetDedicatedServer`, server metadata, callbacks and authentication. Use this only if source inspection/build tests show the UE 5.8 OSS implementation does not expose a required operation or has a verified limitation.
3. **Do not initialize both independently without a documented ownership model.** If OSS Steam already owns Steam Game Server initialization/callback pumping for a process, a second raw initialization could conflict or duplicate lifecycle/callback handling. Confirm the exact 5.8 implementation before adding any direct SDK calls.
4. Steam player authentication is not the same as PSZ match admission. A Steam-authenticated player can still be rejected by PSZ if not on the server's match roster, globally sanctioned, using an invalid build/protocol, or failing PSZ-specific admission checks.
5. Steam server registration is not compute hosting. Neither OSS Steam nor raw Steam Game Server API starts a cloud VM/container, allocates a match process, supervises crashes or bills compute.

### D. What PSZ must implement in C++

**Likely required PSZ C++ work (after UE 5.8 source/build verification):**

- A small `PSZOnlineSubsystemFacade` or equivalent game-layer interface that hides provider-specific calls from gameplay code. It should expose only required operations: initialize platform identity, obtain provider identity/ticket, query/join a server, and report auth result.
- Dedicated-server startup/shutdown orchestration for PSZ-owned state: initialize the selected UE online provider in the correct process, publish PSZ server metadata, handle login/disconnect callbacks, and shut down cleanly. Prefer UE OSS lifecycle where it already owns Steam.
- A Steam-to-PSZ identity mapping boundary. SteamID is a provider subject, not the canonical PSZ account ID. For cross-platform progression, resolve Steam identity to the existing canonical PSZ account on a trusted backend.
- PSZ admission/roster authorization for official matches: validate the reservation/grant, match ID, server ID, account identity, protocol/build compatibility, expiry, replay state and global sanctions. SteamAuth alone does not encode all PSZ rules.
- Steam server metadata mapping: define stable product/build/version, game directory/description, region, map/mode tags, current/max players and query rules. Keep the source of truth in server runtime config and publish only safe public metadata.
- Platform-specific transport selection and connection policy. Keep gameplay RPCs and replication independent from whether the client uses the standard UE NetDriver or an approved Steam-specific path.
- Structured logs/metrics for Steam initialization, login, auth callbacks, listing state, query failures, join failures and shutdown. Never log raw auth tickets, game-server login tokens or publisher keys.

**Likely configuration/editor/build work rather than custom gameplay C++:**

- Enable the built-in Online Subsystem Steam and/or Steam Sockets plugins only for the intended target platforms.
- Add the correct plugin modules to the relevant `.Build.cs` only where source code directly depends on their types.
- Configure platform-specific `.ini` NetDriver definitions, Steam AppID/dev test settings, product/game-directory/description values and server target macros after confirming UE 5.8 exact names/behavior.
- Create PSZ Game, Client and Server targets and package/cook the server separately.
- Configure Steamworks partner-side AppID, dedicated-server tool/metadata and required redistributables. These are partner/build-pipeline tasks, not gameplay code.
- Set server default map, server build configuration, packaging exclusions and platform-specific settings in project configuration.
- Blueprint should not own security-critical identity, admission, Steam ticket verification or server authority. Those remain C++/backend responsibilities.

### E. Platform decision for Plague-Strike Zombie

| Platform/process | Steam OSS | Steam Sockets | PSZ transport requirement |
|---|---|---|---|
| Windows Steam client | Primary candidate for Steam identity/platform services | Candidate, subject to test | Must connect to the same authoritative UE Dedicated Server as mobile clients |
| Linux UE Dedicated Server | Candidate for Game Server registration/auth; exact UE 5.8 Linux behavior untested | Candidate only if selected and validated on Linux | Server process must support the chosen common gameplay transport and independent server authority |
| Android client | Do not make Steam OSS a required dependency | Not supported by documented Steam Sockets platform list | Use a non-Steam UE transport/provider path compatible with the server |
| iOS client | Do not make Steam OSS a required dependency | Not supported by documented Steam Sockets platform list | Use a non-Steam UE transport/provider path compatible with the server |

**Transport conclusion:** do not set SteamSockets as the universal `GameNetDriver` for all targets. Epic explicitly documents that Steam Sockets builds support Windows/macOS/Linux and are stripped on devices outside those platforms, where Unreal falls back to its standard network protocol. PSZ needs a verified common transport path for Windows, Android and iOS. Standard UE IP/UDP is the baseline candidate to prototype; any SDR/EOS/provider relay path is a separate decision requiring approval, exact SDK support and end-to-end tests.

**Identity conclusion:** Steam can remain the PC identity provider, but mobile identity must be supplied by a separately approved provider/flow. A PSZ canonical account mapping remains necessary only if shared cross-platform progression/account linking is still a launch requirement. Steam OpenID or Steam client tickets must not be assumed to work as mobile game authentication.

### F. Steam dedicated-server startup/auth flow to prototype

1. Build a Linux UE 5.8 Server target from the pinned engine source and package/cook server content.
2. Start the headless server with a known AppID/test environment and a controlled server configuration.
3. Initialize Steam Game Server functionality through the selected UE 5.8 OSS path. Confirm whether OSS owns initialization and callback pumping; do not add a second raw `SteamGameServer_Init` call unless source inspection proves it is required.
4. Select persistent game-server login token versus anonymous login based on the server distribution and listing requirements. Keep persistent login tokens on the server only; never place them in a client build, public config, repository or logs.
5. Mark the process as dedicated before login, set product/version and public metadata, and verify server login/secure/listed state through callbacks and Steam browser/query APIs.
6. Connect a Windows Steam client; verify authentication callbacks and normal UE gameplay replication. Confirm that disconnect/revocation callbacks close the PSZ player session correctly.
7. On official match join, independently validate PSZ admission grant/roster and global sanction state. Steam authentication is necessary for Steam identity, not sufficient for PSZ match authorization.
8. Shut down cleanly, log off if required by the chosen API lifecycle, release query handles/callback registrations and verify the server disappears or is marked offline as expected.
9. Repeat with a mobile client using the selected non-Steam transport and mobile identity flow. A successful Steam PC test does not prove mobile compatibility.

### G. Required verification matrix before declaring the integration implemented

- Exact UE 5.8 source inspection: plugin availability, Steamworks SDK version, server-specific code paths, compile guards, callback ownership and Linux library staging.
- Windows Development/Shipping client build with Steam enabled; launch via Steam and controlled development AppID.
- Linux Development/Shipping Dedicated Server build; startup without Steam desktop client; required Dedicated Server Redistributables packaged.
- Steam Game Server login: persistent token and anonymous modes; secure state; reconnect after Steam outage; token rotation/revocation.
- SteamAuth: valid ticket, invalid ticket, expired ticket, cancelled ticket, Steam outage, duplicate login and disconnect handling.
- Server browser: registration, filtering, metadata/rules, player count, ping, offline removal and query callback cancellation/release.
- Direct join and match join: Steam identity valid but PSZ roster invalid must be rejected; valid identity and valid admission must be accepted.
- Windows ↔ Linux Dedicated Server connection over the chosen transport.
- Android ↔ Linux Dedicated Server and iOS ↔ Linux Dedicated Server using the same authoritative simulation and approved non-Steam transport.
- Transport fallback and failure tests: Steam client absent, Steam service unavailable, UDP blocked, relay unavailable, invalid platform config, server restart.
- Confirm no player-hosted/listen-server fallback is exposed for official competitive matches.
- Confirm no Steam API key, publisher Web API key, persistent server token or auth ticket appears in client files, logs or crash telemetry.

### H. Scope recommendation

**Use first:** UE 5.8 built-in OnlineSubsystemSteam for the Steam PC integration prototype; UE Dedicated Server target and replication for authoritative gameplay; standard UE transport as the cross-platform baseline candidate.

**Do not write yet:** a second raw Steam server lifecycle layer, a custom Steam master-server browser, a duplicate Steam auth system, SteamSockets universal transport, or a custom UE replication/socket stack.

**Write in PSZ C++ when the project exists:** a narrow provider facade, PSZ admission/roster checks, identity mapping, server metadata adapter and structured lifecycle/error handling. The exact source modules and classes must be chosen after inspecting the pinned UE 5.8 source, not guessed from 5.9 documentation.

**Defer:** Steam Datagram Relay for non-Steam mobile until Valve eligibility/approval and the required SDK/API path are confirmed; EOS transport/session integration until a concrete cross-platform gap is demonstrated.

### I. Source confidence and explicit limitations

- **Confirmed in UE 5.8 API documentation:** `OnlineSubsystemSteam` plugin/module exists; its documented API includes Steam-specific identity/session/auth/server-login related types. UE 5.8 UBT documentation includes a Server target type.
- **Confirmed in Epic's current Steam OSS guide, but the surfaced guide is UE 5.9:** configuration pattern for OSS Steam, Steam NetDriver, Sessions/Lobbies, dedicated-server product macros and SteamAuth packet handler. Treat as a lead, not a pinned-5.8 guarantee.
- **Confirmed in Epic's current Steam Sockets guide:** Steam Sockets platform scope and non-Windows/macOS/Linux fallback behavior.
- **Confirmed in Valve documentation:** raw Game Server API initialization, login modes, dedicated-server flag, server auth callbacks and metadata APIs; Valve also requires dedicated-server redistributables for server environments without a Steam client.
- **Not confirmed:** successful UE 5.8 Linux Dedicated Server + Steam OSS integration for PSZ; exact Steam SDK revision bundled/expected by the installed UE 5.8 distribution; mobile-to-server transport; SDR eligibility; any live AppID/partner settings.
- **Not performed:** no UE project exists in the repository, no PC is currently available for the user, no engine source was compiled, no SDK was installed, no Steam account/app configuration was changed, and no runtime tests were run.

### Official references reviewed

- Epic — UE 5.8 OnlineSubsystemSteam API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineSubsystemSteam?application_version=5.8
- Epic — UE 5.8 Unreal Build Tool Target Reference: https://dev.epicgames.com/documentation/unreal-engine/unreal-engine-build-tool-target-reference?lang=en-US
- Epic — Online Subsystem Steam guide (the currently surfaced detailed page is UE 5.9; do not treat it as UE 5.8 proof): https://dev.epicgames.com/documentation/en-us/unreal-engine/online-subsystem-steam-interface-in-unreal-engine
- Epic — Steam Sockets guide: https://dev.epicgames.com/documentation/unreal-engine/using-steam-sockets-in-unreal-engine
- Epic — Dedicated Server setup guide (the currently surfaced walkthrough is UE 5.9): https://dev.epicgames.com/documentation/unreal-engine/setting-up-dedicated-servers-in-unreal-engine?lang=en-US
- Epic — Linux Development Requirements (version table lists UE 5.7–5.8 toolchain): https://dev.epicgames.com/documentation/unreal-engine/linux-development-requirements-for-unreal-engine?lang=en-US
- Valve — ISteamGameServer API: https://partner.steamgames.com/doc/api/ISteamGameServer
- Valve — Steamworks API Overview / Dedicated Server Redistributables: https://partner.steamgames.com/doc/sdk/api

**Section status:** research-only. No UE 5.8 compatibility claim beyond the exact documented API surface; all integration gates remain untested.


---

## 16. Cross-platform UE 5.8 game transport architecture (Windows / Android / iOS clients + Linux Dedicated Server)

### A. Decision problem

This section separates four layers that must not be conflated:

1. **Gameplay transport and replication:** Unreal NetDriver, connections, packet delivery, Actor replication and RPCs.
2. **Online identity and social/session services:** Steamworks and/or EOS login, friends, lobbies, sessions and server discovery.
3. **PSZ admission/control plane:** canonical PSZ account, match roster, reservation, server allocation, sanctions and admission grant.
4. **Hosting/network edge:** Linux server process, public UDP reachability, firewall, DDoS protection, relay where justified, compute lifecycle and bandwidth cost.

A successful EOS or Steam login does not by itself establish a gameplay network path. A lobby/session is not the replicated game connection. A valid transport connection does not itself authorize a player to join a particular PSZ match.

### B. UE 5.8 evidence

- The pinned UE 5.8 API reference exposes the generic `UNetDriver` / `UIpNetDriver` networking stack and the `OnlineSubsystemUtils` plugin. The API index lists `UNetDriverEOS` as a derived `UIpNetDriver` class.
- The pinned UE 5.8 API reference exposes `UNetDriverEOS` in the `SocketSubsystemEOS` plugin. Its API documents `InitConnect`, `InitListen`, socket-subsystem selection and a P2P socket configuration property. This confirms that an EOS NetDriver class exists in the UE 5.8 API surface; it does not prove the exact PSZ topology works on all target platforms.
- The pinned UE 5.8 API reference exposes `OnlineSubsystemEOS`, and the UE 5.8 plugin index lists Online Subsystem implementations including Steam, EOS, Google Play and iOS.
- Epic's official `EOS-Getting-Started` repository explicitly describes itself as an Unreal Engine 5.8 OSS tutorial. It distinguishes EOS Lobbies (P2P) from EOS Sessions (dedicated-server path), and marks its default `P2PMODE=0` as the dedicated-server topology. It is a valuable implementation reference, not proof that PSZ's chosen server transport, hosting provider or mobile builds have been tested.
- Epic's generic networking documentation describes the client/server replication model and server authority. The generic engine networking stack is therefore the gameplay layer; provider plugins should not replace PSZ's authoritative gameplay rules.

### C. Candidate architecture for PSZ prototype

**Recommended first prototype candidate — not yet selected as a production transport:**

- Use Unreal's standard IP networking path (`UIpNetDriver` / standard UDP socket path) between Windows, Android and iOS clients and a Linux Dedicated Server.
- Keep the Linux Dedicated Server as the only authoritative gameplay host for official matches. No listen-server or player-hosted fallback.
- Use EOS Connect / Sessions only for the specific identity and session functions that survive the prototype; use Steam platform integration on Steam PC where required. Keep PSZ backend as the authority for canonical account, roster, reservation and global sanctions.
- At server admission, validate the provider proof and PSZ-issued, short-lived, server/match/account-bound admission grant. Then validate the roster and all gameplay state on the server. Never treat an EOS session membership or Steam login alone as PSZ match authorization.
- Make the transport endpoint a server allocation output, not a client-selected arbitrary host. The client receives a trusted server address/connection descriptor only after PSZ matchmaking and admission workflow succeeds.
- Keep transport behind a narrow project-level connection/provider facade so discovery/auth providers can change without rewriting weapon, movement, replication or damage code. Do not create a custom replication stack or a second raw socket gameplay protocol.

**Why this is the leading candidate:** a common IP/UDP gameplay path avoids making Steam-only transport a requirement for Android/iOS and avoids requiring listen-server P2P. It also keeps Unreal's native replication model intact. However, Android/iOS package behavior, network restrictions, Linux server interoperability, packet sizing, NAT reachability, latency and security must be proven in real builds before production selection.

### D. EOS and Steam boundaries

- **EOS P2P:** do not select it as the official match transport. Epic's UE 5.8 sample explicitly separates its P2P lobby/listen-server mode from its dedicated-server Sessions path. PSZ has already ruled out player-hosted/listen-server official matches.
- **EOS Sessions:** can be evaluated as a cross-store session/discovery/handshake service for dedicated-server matches. It does not, by itself, prove the game packet path or replace the PSZ matchmaker, allocation and admission checks.
- **EOS NetDriver:** exists in UE 5.8 API documentation. Do not assume it is automatically the correct dedicated-server transport or that its P2P-related socket mode is appropriate. Test the exact client-to-Linux-server mode with P2P disabled and verify whether the path is direct IP, EOS relay, or another supported mode before adopting it.
- **Steam OSS:** use for Steam-specific identity/platform integration and Steam-native server discovery where desired. Steam Sockets remains optional for PC-only experiments and cannot be the one transport shared by Android/iOS.
- **Steam Datagram Relay:** keep as a separate candidate for protected/relayed traffic only after Valve partner eligibility, Game Coordinator requirements, SDK access, mobile-client integration and cost/operational design are verified. SDR does not create or pay for server compute.
- **Do not run EOS P2P and Steam Sockets as two competing gameplay transports by default.** One cross-platform transport baseline should be tested first; provider services can still differ by platform.

### E. Required network and server behavior

- Linux Dedicated Server opens only the required game UDP port(s); hosting firewall/security group and provider allocation must agree with the advertised endpoint.
- Server starts with an allocated match/server identity and a short-lived backend credential. Secrets remain server-side and are not embedded in clients or public config.
- Client connection is followed by server-side provider proof verification and PSZ admission validation. Admission is one-time and replay-resistant.
- Network connection loss, EOS outage, Steam outage, relay outage or backend outage must fail closed for new admission without silently converting an official match into a player-hosted session.
- Existing active matches should continue under the defined server-authoritative policy during a control-plane outage where safe; the match server must not depend on a live browser/panel connection for every gameplay tick.
- Standard IP transport requires a reachable server endpoint. NAT traversal, relay, DDoS protection, UDP filtering, IPv4/IPv6 and mobile carrier behavior are deployment questions, not solved merely by enabling a UE plugin.
- Keep control-plane HTTPS traffic separate from the high-frequency UDP gameplay channel.

### F. What UE provides vs what PSZ must implement

| Area | Unreal / provider capability | PSZ responsibility |
|---|---|---|
| Replication and RPC | UE NetDriver, Actor replication, RPC framework | Server-authoritative gameplay, RPC validation, rate limits and anti-cheat checks |
| IP transport | UE IP NetDriver / UDP networking | Endpoint allocation, firewall/provider setup, connection policy and production network protection |
| EOS identity/sessions | UE EOS OSS integration and EOS services | Canonical PSZ account mapping, roster, match rules and backend admission |
| Steam identity/server browser | UE Steam OSS / Steamworks APIs | PSZ account linking, PSZ-specific access policy and cross-platform discovery path |
| Dedicated server | UE Server target/runtime | Build pipeline, Linux deployment, autoscaling/provider adapter, health/readiness and lifecycle |
| Cross-platform UI/input | UE platform abstraction and platform-specific input systems | Same gameplay rules, separate control layouts, device profiles and mobile performance |
| Relay | EOS/Valve/provider-specific services, subject to their respective capabilities and eligibility | Choose one supported route, validate platform coverage, monitor cost and handle relay failure |

### G. Prototype sequence and pass/fail gates

1. Build a minimal UE 5.8 C++ project with a Linux Dedicated Server target and one Windows client using the standard IP NetDriver.
2. Verify connect, disconnect, reconnect, travel, packet loss simulation, server restart, server authority and replication.
3. Build Android and iOS clients from the same gameplay/network code and connect each to the same Linux Dedicated Server. Test real devices and real mobile networks, not editor PIE alone.
4. Validate UDP reachability across home broadband, mobile carrier NAT, restrictive Wi-Fi and the chosen hosting provider. Record RTT, packet loss, jitter, disconnect rate and bandwidth per player.
5. Add EOS Connect and EOS Sessions as a separate test layer without changing the gameplay transport. Prove that the session returns the allocated dedicated-server endpoint and that the server independently validates PSZ admission.
6. Add Steam PC login/server discovery separately; verify Steam users can join the same PSZ match as non-Steam mobile clients.
7. Only if direct UDP has a demonstrated reliability, security or reachability gap, prototype a relay path (EOS/SDR/provider) and compare its platform coverage, operational constraints and per-GB cost.
8. Test control-plane outages and provider/relay outages. No P2P/listen-server fallback is permitted for official competitive matches.

**Required acceptance evidence:** successful packaged builds for all three client platforms, Linux server build, repeatable connection tests, server-side admission rejection tests, packet-loss/latency measurements, network logs with secrets redacted, and a documented cost/coverage comparison for direct vs relay traffic.

### H. Explicit unresolved questions

- Exact UE 5.8 plugin binaries/source and platform allow-list for `SocketSubsystemEOS` and `OnlineSubsystemEOS` in the installed distribution.
- Whether the UE 5.8 EOS NetDriver supports the intended Linux Dedicated Server topology without P2P/listen-server assumptions.
- Whether EOS Sessions can consistently return the selected PSZ-allocated server endpoint across Steam PC, Android and iOS clients in the intended storefront configuration.
- Whether Steam PC + EOS Connect users and mobile users can share the chosen identity/session flow without requiring an Epic Account login UI that conflicts with the product's Steam-first account policy.
- Android/iOS UDP behavior on real devices/carriers, IPv6-only networks, restrictive NAT and background/resume transitions.
- Hosting provider support for public UDP, IPv6, DDoS mitigation, on-demand server lifecycle, geographic placement and usage-based billing.
- Whether a relay is needed at all after direct UDP tests; if so, which relay has platform coverage and acceptable cost/partner requirements.

### I. Source confidence and limitations

- **Confirmed in UE 5.8 API reference:** `UIpNetDriver`, `UNetDriverEOS`, `OnlineSubsystemEOS`, `OnlineSubsystemUtils` API/plugin entries exist.
- **Confirmed in Epic's official UE 5.8 sample repository:** it is an UE 5.8 Online Subsystem EOS tutorial and distinguishes P2P Lobbies/listen-server from EOS Sessions for dedicated servers.
- **Confirmed by Epic crossplay documentation:** EOS services such as Authentication, Lobbies and Sessions are platform-agnostic on supported EOS platforms; this does not guarantee every UE plugin feature, platform build or transport configuration is supported for PSZ.
- **Not confirmed:** a working UE 5.8 Windows + Android + iOS client to Linux Dedicated Server build using one selected transport; production-grade EOS NetDriver dedicated-server topology; SDR mobile coverage; any real latency, packet-loss, relay or cost measurement.
- **Not performed:** no UE project/build/device test exists in this repository; no engine/plugin source was compiled; no EOS product credentials, Steam AppID, hosting provider or relay service was configured.

### Official references reviewed

- Epic — UE 5.8 `UNetDriverEOS` API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/SocketSubsystemEOS/UNetDriverEOS?application_version=5.8
- Epic — UE 5.8 `UIpNetDriver` API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineSubsystemUtils/UIpNetDriver?application_version=5.8
- Epic — UE 5.8 `OnlineSubsystemEOS` API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineSubsystemEOS?application_version=5.8
- Epic — UE 5.8 `OnlineSubsystemUtils` plugin index: https://dev.epicgames.com/documentation/unreal-engine/API/PluginIndex/OnlineSubsystemUtils?application_version=5.8
- Epic — UE 5.8 Networking module API: https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/Networking?application_version=5.8
- Epic — official UE 5.8 EOS OSS tutorial repository: https://github.com/EpicGames/EOS-Getting-Started/blob/main/OnlineSubsystemEOS/README.md
- Epic — EOS crossplay introduction: https://dev.epicgames.com/docs/epic-online-services/accounts-and-social/crossplay/crossplay-introduction
- Epic — Networking Overview (currently surfaced detailed guide is UE 5.9; use as general concept reference, not pinned 5.8 proof): https://dev.epicgames.com/documentation/en-us/unreal-engine/networking-overview-for-unreal-engine

**Section status:** research/design only. No transport has been selected as production-ready. The standard IP/UDP path is the recommended first prototype candidate, pending packaged cross-platform and Linux server tests.


---

## 17. EOS Connect + EOS Sessions + PSZ Matchmaker + Dedicated Server flow

### A. Finding from Epic's official UE 5.8 sample

EpicGames' `EOS-Getting-Started` repository currently states that it targets Unreal Engine 5.8 and includes a dedicated-server tutorial (Tutorial 5). It explicitly separates:
- EOS Lobbies + EOS P2P for a listen-server topology (`P2PMODE=1)); and
- EOS Sessions for a Dedicated Server topology (`P2PMODE=0), the repository's default.

The dedicated-server sample implements the following server lifecycle:
1. Dedicated server creates an EOS session with `bIsDedicated=true` and `bUseLobbiesIfAvailable=false`.
2. Server registers each connected player with `RegisterPlayer`.
3. Server can update session attributes, e.g. a phase field.
4. Server starts the EOS session when its example player capacity is reached.
5. Server unregisters players, ends the session when empty, and destroys it during shutdown.

The client sample searches EOS sessions, selects a search result, calls `JoinSession`, and then browses to a connection string. This confirms a UE 5.8 implementation pattern for a dedicated-server session lifecycle; it does not establish a PSZ matchmaking or server-allocation system.

**Important sample limitation:** the tutorial deliberately overrides the resolved connection string with `127.0.0.1:7777` for local testing. Its source comment says a real game should use the actual server IP/port and ensure UDP reachability. Do not copy the localhost override into PSZ. The sample also auto-joins the first search result for teaching purposes; PSZ must never use that as its competitive matchmaking policy.

### B. Correct responsibility boundary

**EOS Connect**
- Authenticates a player to EOS Game Services through a configured external identity provider.
- Returns a Product User ID (PUID) for EOS services.
- Supports provider types including Steam, Google and Apple, subject to Developer Portal configuration and the platform's ability to obtain the required external authentication credential.
- Can link another external provider to an already logged-in PUID through `EOS_Connect_LinkAccount`, using a continuance token from a prior Connect login flow.
- Does not create or own the canonical PSZ account, PSZ sanctions, match roster or PSZ purchase ledger.

**EOS Sessions**
- Represents a dedicated server's online session, its advertised attributes, capacity and participating EOS users.
- Supports create, search, join, register/unregister, start/end/update and destroy operations.
- Can be used as the cross-store session handshake and server-session discovery layer.
- Does not allocate cloud compute, start a Linux server process, choose the PSZ match, enforce PSZ roster policy or replace the PSZ admission grant.

**PSZ Backend / Matchmaker**
- Owns canonical PSZ accounts and maps verified external identities/PUIDs to those accounts.
- Owns queue, party, region/mode selection, match ID, team assignment and authoritative roster.
- Selects or requests an available Dedicated Server allocation and tracks its readiness.
- Issues short-lived, one-time admission grants bound to PSZ account, match, server, reservation and protocol/build context.
- Applies global sanctions before reservation and again at admission.
- Is the authority for whether the player may join the particular PSZ match.

**Hosting provider / allocator**
- Creates or assigns the Linux Dedicated Server compute process and network endpoint.
- Reports process readiness and capacity through a trusted server-side channel.
- Does not decide player identity, PSZ roster membership or global sanctions.

### C. Recommended PSZ end-to-end sequence (design proposal)

1. **Client platform authentication:** Steam PC obtains a Steam-authenticated identity; mobile obtains an identity credential supported by the selected mobile sign-in design. Do not accept a client-supplied SteamID/PUID string as proof.
2. **EOS Connect (if enabled for that platform):** client logs in with a configured external provider and receives a PUID. For EOS Game Services, Epic documents that an Epic Games account is not inherently required; external provider credentials can be used. Avoid enabling EAS-only login as a hidden requirement if the product decision remains Steam-first/no mandatory Epic account.
3. **PSZ identity exchange:** backend independently verifies provider proof (Steam ticket or supported EOS Connect token/PUID proof), resolves the canonical PSZ account and establishes/refreshes the PSZ session. The current backend has Steam verification but no EOS Connect verifier; this is a real implementation gap.
4. **Matchmaking:** backend validates account status/sanctions, queue/party eligibility and game version, then creates a match and authoritative roster.
5. **Server allocation:** allocator selects/starts a Linux Dedicated Server. Server authenticates to PSZ backend with a server-scoped credential; backend records server ID, match ID, capacity, build/protocol and endpoint. The server is not marked joinable until readiness checks pass.
6. **EOS server session:** dedicated server logs into EOS using the configured server/client policy and creates a dedicated EOS Session with non-secret attributes such as PSZ match opaque ID, mode, region, map, build/protocol, capacity and phase. Never publish server secrets, reservation tokens, internal host credentials or private player data as EOS attributes.
7. **Session registration with PSZ:** server reports the created EOS session identifier and readiness to PSZ backend over authenticated server-to-server HTTPS. Backend binds EOS session ID to the allocated PSZ server and match. The session ID is a locator, not an authorization credential.
8. **Reservation issuance:** backend issues each roster member a short-lived, one-time grant bound to canonical account + match + server + reservation + protocol/build. The current backend's admission grant design is a foundation, but the issuance gateway/route is not yet wired into the public API.
9. **Client receives assignment:** backend returns only the assigned server/session locator, approved endpoint/connection data and the client's own admission grant. It does not expose arbitrary server browsing or allow the client to choose an untrusted host.
10. **EOS session join (if used):** client joins the exact assigned dedicated-server session, not the first public result. Session membership is a discovery/coordination step, not the PSZ authorization decision.
11. **Gameplay connection and admission:** client establishes the UE gameplay connection to the allocated Linux server. Server independently validates the authenticated provider identity, resolves it to the PSZ account, verifies the one-time grant and checks match/server/roster/build/sanction state before spawning or granting gameplay. Do not place bearer grants or long-lived secrets in URL options, logs or public connection strings.
12. **Session and match lifecycle:** server updates session attributes when appropriate, registers/unregisters participants, starts/ends/destroys the EOS session as the match lifecycle requires, and reports match/server health to PSZ backend. PSZ backend remains the record of match result and sanctions.
13. **Cleanup:** on match completion/failure, allocator/provider releases or recycles compute according to policy; backend revokes outstanding reservations, closes the match and reconciles server/session state.

### D. Session discovery policy

Two possible approaches require prototype validation:

- **Backend-directed exact session selection (preferred):** PSZ backend already knows the EOS session ID for the assigned match and returns it to the client. The UE/EOS integration must prove it can resolve/join the exact session without an unrestricted public search. The session ID is not treated as a secret.
- **Narrow EOS session search:** clients search using a unique opaque PSZ match attribute plus build/region filters, then join only the exact session returned by PSZ assignment. Even if the EOS session is discoverable, the Dedicated Server still rejects anyone without a valid PSZ admission grant.

Do not use broad public EOS session search as PSZ matchmaking. Do not automatically join the first search result. Do not rely on EOS session visibility or slot count as an anti-cheat/admission control.

### E. Cross-platform identity and the Steam-first product requirement

EOS documentation states that EOS Game Services use Connect and do not inherently require players to have an Epic Games account. Supported external providers include Steam, Google and Apple, with provider configuration and external credential acquisition requirements.

However, this does **not** automatically make a Steam identity available to a mobile build or automatically merge separate provider identities into one PSZ account.

Important distinctions:
- Steam PC login, Google mobile login and Apple mobile login are different provider credentials.
- EOS Connect returns a PUID. To use one EOS PUID across external identities, the additional provider must be linked to the existing PUID through the Connect account-linking flow; a first login may otherwise create a separate PUID.
- PSZ can independently map verified Steam/Google/Apple identities to one canonical PSZ account through its own secure account-link workflow. This keeps PSZ account ownership independent of EOS.
- If PSZ progression/inventory remains in PSZ backend, separate EOS PUIDs may be technically tolerable for some EOS features, but EOS services keyed by PUID will not automatically share player data across those unlinked PUIDs.
- The product goal of using one Steam account as the only login on PC and mobile remains **unproven**. Steamworks PC authentication, Steam OpenID browser authentication and EOS Connect Steam external-auth credentials are different mechanisms. Do not assume that Steam PC tickets can be acquired on Android/iOS or that browser Steam OpenID can be passed directly to EOS Connect.
- Do not silently introduce mandatory Epic Account Services (EAS) login. Epic documents that a game using both EAS and EOS Game Services must use an Epic account or proxy account for the Game Services login path. If the no-mandatory-Epic-account requirement remains, prototype EOS Connect-only external-provider authentication and separately validate each platform.

**Decision gate:** before finalizing the identity architecture, prove a real Steam PC login and mobile login path on Android/iOS, prove how a user links those identities to the same PSZ account, and determine whether a shared EOS PUID is actually required for the EOS services PSZ chooses. Do not commit to Steam-only mobile login until the mobile credential acquisition and storefront/platform rules are verified.

### F. Failure and availability policy

- **EOS unavailable before match creation:** do not advertise a new EOS session or mark the allocated server joinable; backend may hold/retry allocation or fail the match cleanly.
- **EOS unavailable during an active match:** do not automatically terminate an otherwise healthy server-authoritative match solely because session discovery/control services are down. Existing gameplay transport and simulation should continue under a defined policy; new joins/invites may be disabled.
- **PSZ backend unavailable before admission:** fail closed for new joins; no unverified player is admitted.
- **PSZ backend unavailable during an active match:** server continues current authoritative simulation; it does not convert to listen-server/P2P. Match result/reporting may be queued locally with bounded durable retry and idempotency, subject to implementation.
- **Allocator/provider unavailable:** no server is reported ready; queue/matchmaking retries or cancels according to timeout policy.
- **Session create/register/start failure:** server reports not-ready/failure to backend; do not silently advertise a half-initialized match.
- **Client disconnect/reconnect:** reconnect requires a still-valid roster/reservation policy and server-side revalidation; never assume EOS session membership alone authorizes a reconnect.
- **No P2P/listen-server fallback** for official competitive matches under any outage condition.

### G. Current PSZ backend gap assessment

Based on the earlier source audit, the repository currently has:
- Steam ticket verification and canonical PSZ account mapping.
- Short-lived server/match-bound admission grant design and one-time consume logic.
- Dedicated Server Registry domain model and migration, but no complete public provisioning/heartbeat/allocator route path.
- No EOS Connect verifier, no PUID-to-PSZ identity resolver, and no EOS account-link workflow.
- No EOS session create/register/destroy integration in a UE Dedicated Server process.
- No public reservation-issuance endpoint wired to the current router.
- No matchmaker/queue/party/region selector or hosting-provider allocator adapter.
- No UE Dedicated Server agent/process or packaged UE project in this repository.

Therefore, this section is an architecture and implementation-gap audit, not a claim that EOS Sessions, matchmaking or server allocation already works in PSZ.

### H. Implementation boundaries (future work; no code written here)

**UE C++ modules likely required after the UE 5.8 project exists:**
- Platform identity adapters (Steam PC and separately validated mobile provider adapters).
- EOS Connect adapter and PUID lifecycle/linking support only if EOS features require it.
- EOS Dedicated Server session lifecycle manager: create/update/register/start/end/destroy; asynchronous delegates, retry and teardown handling.
- PSZ connection/admission component that sends the admission proof through a secure, non-URL channel and blocks pawn/gameplay until server validation completes.
- Server readiness/health reporter using a server-scoped backend credential.
- Client assignment/join coordinator that accepts only backend-issued match assignments and handles network/travel errors.
- Structured logs/metrics with token, ticket, PUID and private endpoint redaction.

**Backend work required:**
- EOS Connect token/PUID verification path (or a trusted server-side verification design).
- Canonical account mapping for provider subjects and PUIDs, with safe linking/unlinking and account recovery.
- Matchmaker/queue/party/region/mode selection and authoritative roster.
- Allocator/provider adapter and trusted server registration/readiness/heartbeat.
- Reservation issue endpoint, rate limits, grant revocation and one-time admission integration.
- EOS session ID ↔ PSZ server/match binding, expiry and reconciliation.
- Sanctions checks before reservation and at admission.
- Match result and server lifecycle reconciliation.

### I. Prototype gates

1. Build the Epic UE 5.8 EOS OSS sample and its `P2PMODE=0` dedicated-server path as a reference baseline; record exact engine revision, plugin versions and platform binaries.
2. Replace the sample's localhost-only join override with a real Linux Dedicated Server endpoint and verify EOS session search/join plus actual UDP gameplay connection.
3. Confirm session attributes, capacity, join-in-progress behavior, register/unregister, start/end/destroy and server restart cleanup.
4. Add a minimal PSZ mock allocator/backend: server receives a match assignment, creates its EOS session, reports session ID/ready state, and client receives the exact assignment.
5. Test an unassigned client, wrong match, wrong server, expired/replayed grant, already-consumed grant, full server, wrong build/protocol, sanctioned account and forged PUID/account claims. Every invalid case must be rejected before pawn spawn.
6. Test Steam PC + Android + iOS clients in the same Linux DS match. Verify each platform's actual provider credential path and whether they share or intentionally do not share an EOS PUID.
7. Test EOS outage, backend outage, provider outage, server crash, duplicate callbacks, delayed session indexing, concurrent join bursts, reconnect and stale session cleanup.
8. Only then decide whether EOS Sessions is the chosen cross-store handshake or whether PSZ backend direct assignment plus another provider-neutral mechanism is simpler.

**Acceptance evidence:** packaged UE 5.8 builds, Linux server build, end-to-end logs with secrets redacted, proof of exact session-to-server binding, admission security tests, identity-linking tests, outage behavior and operational/cost evidence.

### J. Source confidence and limitations

- **Confirmed in Epic's official UE 5.8 EOS OSS sample:** repository explicitly targets UE 5.8; dedicated-server Tutorial 5 uses EOS Sessions; server session is created as dedicated, players are registered/unregistered, session is started/ended/destroyed; client searches/joins a session. The sample distinguishes this from P2P Lobby/listen-server mode.
- **Confirmed in sample source:** local test deliberately overrides the resolved connect string with `127.0.0.1:7777`; this is not a production endpoint/allocation implementation.
- **Confirmed in EOS official documentation:** EOS Game Services use Connect and can authenticate supported external providers without inherently requiring an Epic Games account; provider list includes Steam, Google and Apple; Connect supports linking another external identity to an existing PUID.
- **Confirmed in EOS Sessions documentation:** session lifecycle, join/search, session details, host address, open slots and custom attributes are part of the service.
- **Not confirmed:** UE 5.8 sample works unmodified for PSZ's Linux hosting/provider, real public endpoint, cross-platform Steam/Android/iOS identity path, or selected transport; PSZ's exact EAS/EOS Connect account policy; mobile Steam credential availability; production allocator/heartbeat integration.
- **Not performed:** no EOS product/artifact configured, no Steam/Google/Apple provider configured, no UE build, no Linux server run, no mobile device test, no live EOS session, no real matchmaking or allocation test.

### Official references reviewed

- Epic — UE 5.8 EOS OSS sample README (dedicated-server Tutorial 5 / P2PMODE): https://github.com/EpicGames/EOS-Getting-Started/blob/main/OnlineSubsystemEOS/README.md
- Epic — UE 5.8 sample dedicated server session implementation: https://github.com/EpicGames/EOS-Getting-Started/blob/main/OnlineSubsystemEOS/Source/EOS_OSS_Tutorial/EOSGameSession.cpp
- Epic — UE 5.8 sample client session search/join implementation: https://github.com/EpicGames/EOS-Getting-Started/blob/main/OnlineSubsystemEOS/Source/EOS_OSS_Tutorial/EOSPlayerController.cpp
- Epic — EOS Overview / Game Services vs Epic Account Services: https://dev.epicgames.com/docs/epic-online-services/eos-overview
- Epic — Identity Provider Management: https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/identity-provider-management
- Epic — EOS Connect LinkAccount: https://dev.epicgames.com/docs/api-ref/functions/eos-connect-link-account
- Epic — EOS Sessions Introduction: https://dev.epicgames.com/docs/epic-online-services/multiplayer/lobbies-and-sessions/sessions-interface/sessions-intro
- Epic — Get Information About a Session: https://dev.epicgames.com/docs/epic-online-services/multiplayer/lobbies-and-sessions/sessions-interface/get-information-about-a-session
- Epic — EOS Connect API Reference: https://dev.epicgames.com/docs/api-ref/interfaces/connect

**Section status:** research/design only. EOS Sessions is a viable UE 5.8 dedicated-server integration candidate confirmed by Epic's sample, but not selected as PSZ production matchmaking. PSZ Matchmaker, allocator, EOS identity verification, server-session binding and secure admission remain to be implemented and tested.


---

## 18. Dedicated Server lifecycle, on-demand hosting, autoscaling and cost audit

### A. Product requirement and architecture boundary

PSZ's hosting requirement is to avoid a permanent developer-owned fleet with recurring idle compute charges. Official matches must still run on authoritative dedicated servers; player-hosted/listen-server/P2P fallback is not acceptable.

Separate the lifecycle into:
1. Matchmaker decides that a match is ready to be hosted.
2. Allocator requests a server deployment or reserves an existing ready process.
3. Hosting provider starts/assigns compute and exposes a reachable endpoint.
4. Dedicated Server boots, loads the game build/map, initializes gameplay networking and authenticates to PSZ backend.
5. Server reports readiness with its server identity, match assignment, build/protocol, capacity and endpoint.
6. PSZ backend binds the server to the match and issues player reservations.
7. Players connect and pass PSZ admission.
8. Match ends; server flushes authoritative result/telemetry and acknowledges shutdown.
9. Orchestrator terminates the deployment or returns a reusable process to an eligible pool.
10. Backend reconciles completion, revokes unused grants and expires stale server records.

**Critical:** a server process being allocated is not the same as a server being ready. Do not send clients an endpoint until the game process has completed initialization and the provider/PSZ readiness checks pass.

### B. Hosting model comparison

#### 1. Edgegap Edge Cloud — leading on-demand candidate for an early prototype

Current public Edgegap pricing page lists:
- $0.00115 per vCPU per minute, billed by minute, on-demand.
- $0.10 per GB monthly egress.
- Public statement: 0 active servers = $0.
- Deployments from 0.25 to 4 vCPU.
- Edge Cloud container runtime limited to 24 consecutive hours.
- Public page also states a minimum $1 charge in a month in which at least one deployment is made, even if calculated usage is below $1.
- Private Fleet is a separate reserved-capacity product: $0.0261/vCPU/hour, $280/host/month on 12-month term or $350 month-to-month, 16 vCPU total / 14.7 usable, with 6 TB egress included per host.

This pricing is a vendor-published public list price, not a quote or guaranteed future price. Confirm tax, billing increments, region availability, resource limits, DDoS features, contract terms and account eligibility before production.

Edgegap documents a Match-Bound model where matchmaking can start servers on demand, and a Deploy API for custom backend integration. The lifecycle includes deployment request, resource placement, container boot, post-processing and a Ready state. A deployment may be Ready before the game engine is actually ready to accept connections; PSZ must use its own authenticated game-process readiness signal rather than treating provider deployment status as sufficient.

The provider also documents a 40 requests/second rate limit for Deploy API and advises coordinating release traffic. Do not create one deployment request per player; allocate one server per match and make retries idempotent.

**Fit:** usage-based match-bound server deployment is aligned with PSZ's no-idle-compute objective. The 24-hour maximum is compatible with ordinary match-based sessions only if PSZ enforces a hard match/server lifetime and handles unusually long sessions safely. Edgegap is not selected or integrated.

#### 2. Amazon GameLift Servers — managed alternative with scale-to-zero support

AWS documents managed EC2 and managed container hosting, game-session queues, placement across fleets/locations, player latency policies, cost-based priorities, Spot/On-Demand options and automatic fleet scaling.

AWS now documents Scale To/From Zero for supported fleet locations:
- Scale-in to zero after a configured period with no active game-session activity.
- Scale-out when a game-session creation request arrives.
- The first new session after scale-to-zero may wait for capacity startup; test cold-start delay and queue timeout.
- A placement request is not ready merely because it was accepted: connection information is final only after placement reaches FULFILLED.

Pricing is not one universal per-match rate. Managed hosting compute depends on EC2 instance family/type/size, region, On-Demand vs Spot and duration; data transfer and service-specific charges may apply. Use the live AWS pricing calculator and the current region/instance price table for any estimate. Do not compare AWS and Edgegap using a fabricated flat hourly rate.

GameLift's managed placement queues can prioritize latency, cost and location and can search across multiple fleets/regions. It can reduce the amount of custom placement infrastructure PSZ must operate, but the PSZ backend still owns canonical identity, global sanctions, PSZ party/team rules, reservation grants and the authoritative game roster.

**Fit:** strong managed alternative if its regional availability, Linux UE Dedicated Server integration, cold-start time, pricing and required server SDK workflow are acceptable. Not selected or tested.

#### 3. Agones + Kubernetes — maximum control, higher operational burden

Agones is an open-source Kubernetes game-server orchestration system. Its GameServerAllocation API selects and atomically allocates an available GameServer from a Fleet or other managed set. Allocation does not itself create new cloud compute.

Agones can work with Kubernetes cluster autoscaling so nodes are added when pods cannot be scheduled and removed when unused nodes become eligible. However:
- Kubernetes control-plane/cluster charges, node capacity, load balancers, disks, network egress, monitoring and operations may remain.
- A minimum warm node pool improves cold-start time but creates idle cost.
- Scaling GameServer Fleets to zero is not the same as scaling the entire Kubernetes infrastructure and control plane to zero.
- PSZ would operate or pay for the Kubernetes/cloud foundation and maintain Agones, node autoscaling, upgrades, security, observability and regional capacity.

**Fit:** not recommended for the first release or a solo developer seeking low operational overhead. Reconsider only if traffic volume, provider economics or control requirements justify operating a Kubernetes fleet.

### C. Public Edgegap price calculations (compute only)

Using the currently published Edge Cloud rate:
`$0.00115 × vCPU × minutes`

Illustrative match deployment estimates:

| Server allocation | Compute estimate |
|---|---:|
| 1 vCPU × 60 min | $0.069 |
| 2 vCPU × 60 min | $0.138 |
| 2 vCPU × 90 min | $0.207 |
| 100 matches × 2 vCPU × 60 min | $13.80 |
| 1,000 matches × 2 vCPU × 60 min | $138.00 |

Calculations exclude egress, minimum monthly charge, taxes, retries, startup/runtime overhead beyond the assumed 60/90 minutes, monitoring, backend/database, storage, and any optional services. They are arithmetic scenarios, not a PSZ cost forecast: actual vCPU needs and match duration have not been benchmarked.

Egress formula at the public listed rate:
`$0.10 × billable GB`
The actual egress volume cannot be responsibly estimated until a packaged UE server/client prototype measures traffic per player and match, including replication frequency, voice (if any), retransmission and map/gameplay behavior.

Private Fleet break-even illustration (compute only):
- One host at $280/month divided by $0.00115/vCPU/min = approximately 243,478 vCPU-minutes/month.
- At 2 vCPU per match server, this is approximately 121,739 match-server minutes/month.
- At 60 minutes per match, this is approximately 2,029 matches/month.
This is a simple list-price compute comparison only. It excludes egress savings, usable capacity packing, host utilization, regional coverage, minimum host count, overflow pricing and commitment risk. It is not a recommendation to purchase a Private Fleet.

### D. Recommended PSZ lifecycle design (provider-neutral)

Implement a narrow hosting-provider adapter in the PSZ backend. The game/backend domain should not directly depend on Edgegap/AWS/Agones SDK types.

Proposed provider interface responsibilities:
- `requestDeployment(matchId, regionPolicy, buildId, resourceProfile, idempotencyKey)`
- `getDeploymentStatus(providerDeploymentId)`
- `terminateDeployment(providerDeploymentId, reason, idempotencyKey)`
- `list/receive provider events` for readiness, failure, termination and capacity changes.

These are conceptual operations, not existing repository APIs.

Proposed state machine:
`REQUESTED → ALLOCATING → BOOTING → SERVER_AUTHENTICATING → GAME_READY → MATCH_BOUND → IN_MATCH → DRAINING → TERMINATING → TERMINATED`

Failure/terminal states:
`ALLOCATION_FAILED`, `BOOT_FAILED`, `AUTH_FAILED`, `READINESS_TIMEOUT`, `CRASHED`, `TERMINATION_UNKNOWN`.

Rules:
- Every create/terminate operation uses a stable idempotency key and provider request ID.
- Provider callbacks/webhooks are authenticated, deduplicated and treated as hints; PSZ reconciles with provider status.
- The server must authenticate outbound to PSZ using a server-scoped credential; never trust a public IP or provider deployment ID alone as identity.
- The server reports its build hash/protocol, map/mode, capacity, process boot ID and readiness.
- PSZ marks a deployment joinable only after both provider deployment status and game-process readiness are confirmed.
- Reserve capacity for the full match before returning assignments. A single match gets one authoritative server identity.
- Do not expose provider API keys, server bootstrap secrets or internal metadata to clients.
- Termination is requested only after the server reports match completion and result persistence, or after an explicit timeout/crash recovery policy.
- If termination acknowledgement is missing, mark `TERMINATION_UNKNOWN`, reconcile and alert; do not silently assume compute stopped.
- A crashed/expired deployment invalidates outstanding grants and requires reallocation or a controlled match cancellation.
- Enforce maximum server lifetime, match duration, startup deadline, idle timeout and bounded retry policy.
- No automatic scale-to-zero while an active match or unresolved result write exists.

### E. Warm capacity vs zero idle cost

Pure scale-to-zero minimizes idle compute but adds cold-start latency. A warm pool reduces player wait time but costs money while idle.

Proposed policy:
- Early alpha / low traffic: start with zero warm game servers, use on-demand deployment and show a queue state while the server boots.
- Closed beta / measured demand: evaluate a very small warm pool only in the busiest proven region, with a strict spend cap and automatic expiry.
- Production: use demand forecasts and real queue/placement metrics; do not keep all regions warm by default.
- Community servers are separate: independently hosted community servers are not charged to PSZ's official match compute if their owners operate them. Do not silently mix community server lifecycle with official match allocation.

The matchmaker must account for cold-start time and avoid telling users a match is ready before the server is actually ready. If warm capacity is later enabled, it should be explicit, bounded and observable.

### F. Region and capacity policy

- Select server location using measured player latency/UDP ping data, party fairness, capacity, cost and available provider locations.
- Do not infer the best region from the user's country alone. Measure candidate locations from clients or use provider-supported telemetry.
- For a party, evaluate all members' latency and apply a fairness threshold; do not optimize only for the party leader.
- Keep a controlled fallback region list. A fallback that materially harms latency should be rejected or clearly handled by matchmaking policy.
- Maintain per-region startup failure rate, ready time, queue wait, CPU/memory headroom, packet loss and match completion metrics.
- Provider location availability is dynamic; treat region capacity as runtime data, not a static guarantee.
- Keep Linux Dedicated Server build compatibility, UDP ports, IPv4/IPv6 behavior, DDoS mitigation and mobile carrier reachability as separate validation gates.

### G. What PSZ must implement vs what provider supplies

| Concern | Hosting provider/orchestrator | PSZ responsibility |
|---|---|---|
| Compute creation | VM/container/host deployment | Request correct build/resource profile and enforce spend caps |
| Placement | Region/capacity selection primitives | Party latency/fairness policy and allowed-region rules |
| Process lifecycle | Start/stop container or managed process | Match lifecycle, readiness and safe shutdown contract |
| Health | Infrastructure/process status primitives | Authenticated game readiness, match state and reconciliation |
| Player admission | Some providers offer player sessions/connection metadata | PSZ identity, roster, sanctions, one-time admission grants |
| Matchmaking | Optional provider matchmaking/queues | PSZ rules, team assignment, parties, rank/mode and canonical result |
| Billing | Usage metering/invoice | Per-match cost attribution, alerts, quotas and budget controls |
| Crash recovery | Provider restart/health events | Invalidate grants, reallocate/cancel match and reconcile results |

### H. Current repository gap assessment

Existing repository findings from the prior audit remain:
- Dedicated Server Registry domain model and migration 014 exist, but no complete production HTTP provisioning/heartbeat path.
- No hosting-provider adapter for Edgegap, AWS GameLift or Agones.
- No allocator connected to PSZ Matchmaker.
- No UE Linux Dedicated Server process or readiness/heartbeat agent in the repository.
- No automated server shutdown/result flush protocol.
- No provider billing telemetry, per-match cost ledger, quota or spend alarm integration.
- No live provider account, deployment, invoice or latency test.

No hosting provider has been selected. No server has been deployed or billed. No production pricing agreement exists.

### I. Recommended implementation order

1. Define provider-neutral deployment and lifecycle state machine in backend design docs; no provider SDK yet.
2. Build a mock allocator/provider adapter and test idempotent create, status, failure, crash, timeout and termination reconciliation.
3. Build the UE 5.8 Linux Dedicated Server prototype and prove startup/readiness/shutdown callbacks.
4. Measure server resource usage and network egress for actual PSZ match sizes/maps.
5. Integrate one candidate provider in a private test environment; first test deployment and manual connect, then backend-driven deployment.
6. Load-test concurrent deployments, cold starts, provider throttling, regional failures, duplicate callbacks and termination.
7. Add per-match cost accounting, daily/monthly budgets, hard deployment caps, billing alarms and emergency kill switch before public test.
8. Compare Edgegap Edge Cloud against AWS GameLift managed hosting using measured vCPU/memory/egress/runtime and regional latency.
9. Only after measured traffic demonstrates a benefit, evaluate warm capacity or Agones/Private Fleet economics.

### J. Source confidence and limitations

- **Confirmed from current Edgegap public pricing page:** Edge Cloud list rate, egress rate, 0-active-server statement, 24-hour deployment runtime limit, Private Fleet list prices/capacity and monthly minimum note.
- **Confirmed from Edgegap docs:** Match-Bound matchmaking can request on-demand deployments; Deploy API lifecycle; provider deployment Ready does not itself guarantee the UE game process is accepting connections; Deploy API rate limit; server must be stopped after match completion.
- **Confirmed from AWS official docs:** managed EC2/container hosting pricing factors; queues place sessions across fleets/regions based on latency/cost/capacity; placement connection data is final after FULFILLED; fleet autoscaling; Scale To/From Zero feature.
- **Confirmed from Agones official docs:** GameServerAllocation selects/allocates an existing GameServer; Kubernetes node autoscaler can add/remove nodes based on schedulable demand.
- **Not confirmed:** actual PSZ resource requirements, per-match cost, provider performance in Ukraine/Europe target locations, cold-start time for PSZ build, provider availability for required Linux/UDP topology, final tax/invoice/contract price or production service-level guarantees.
- **Not performed:** no provider account setup, payment, deployment, UE build, network test, load test or invoice inspection.

### Official references reviewed

- Edgegap — current pricing: https://edgegap.com/resources/pricing
- Edgegap — deployments and lifecycle: https://docs.edgegap.com/learn/orchestration/deployments
- Edgegap — matchmaking architecture: https://docs.edgegap.com/learn/matchmaking
- Edgegap — orchestration strategies: https://docs.edgegap.com/learn/orchestration
- Edgegap — persistence and scale-down: https://docs.edgegap.com/learn/orchestration/persistence
- AWS — GameLift hosting and placement: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/gamelift-howitworks.html
- AWS — queue placement: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/queues-intro.html
- AWS — scale fleets to/from zero: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/fleets_scale-to-from-zero.html
- AWS — managed hosting pricing factors: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/gamelift-intro-pricing.html
- AWS — GameLift instance pricing: https://aws.amazon.com/gamelift/servers/pricing/instance-pricing/
- Agones — GameServerAllocation: https://agones.dev/site/docs/reference/gameserverallocation/
- Agones — scheduling and autoscaling: https://agones.dev/site/docs/advanced/scheduling-and-autoscaling/

**Section status:** research/design only. Edgegap Edge Cloud is the leading early prototype candidate based on its public usage-based pricing and match-bound deployment model; AWS GameLift Servers is the managed alternative to benchmark. Neither is selected, integrated or tested. Agones is deferred due to infrastructure and operational overhead.


---

## 19. UE 5.8 Linux Dedicated Server build, container, UDP and lifecycle design audit

### A. Scope and evidence boundary

Target topology:
- One Linux x86_64 Unreal Dedicated Server process per official match as the initial design target; actual packing/concurrency policy must be benchmarked.
- Windows, Android and iOS are clients. They do not host official matches.
- The server is headless and authoritative; no client rendering/UI or player-hosted/listen-server fallback.
- The server binary is packaged independently from the PSZ backend and hosting-provider control plane.

Version discipline:
- UE 5.8 remains the project target.
- Epic's UE 5.8 Build Tool Target Reference confirms a Server target type that excludes client code.
- Epic's Linux Development Requirements page documents the 5.7–5.8 toolchain row as clang 20.1.8 and cross-compile toolchain v26 clang-20.1.8-based; it lists Ubuntu 22.04 / Rocky Linux 8 as recommended development environments for that row.
- Epic's dedicated-server how-to surfaced in this research is version 5.9, not 5.8. Its generic concepts are useful, but its click path/build recipe is not a verified UE 5.8 procedure.
- Epic describes its UE container support as Beta. A packaged Linux server can still be placed in a Linux container, but the project must not assume every UE container workflow is a fully supported production feature.

### B. Build target and packaging design

Required project target:
- Add a dedicated PlagueStrikeZombieServer.Target.cs deriving from TargetRules and setting Type = TargetType.Server.
- Keep the module name PlagueStrikeZombie.
- Keep server-only code out of client builds through target/platform guards and module dependencies.
- Build a Linux x86_64 Server target with the exact UE 5.8 toolchain. Do not build a Game target and merely pass -server as a substitute for a true Server target.
- Cook only maps/assets needed by the server. Server must not package client-only UI, high-resolution textures, cosmetics presentation assets or unnecessary audio/rendering dependencies.
- Preserve matching build ID/protocol version and cooked content compatibility between clients and server. A client/server mismatch must fail admission rather than attempt unsafe compatibility.

Proposed packaging stages:
1. Compile UE 5.8 Linux Server target.
2. Cook server-required maps/assets.
3. Stage/package/archive the LinuxServer output.
4. Generate a manifest with immutable build ID, source revision, engine version, target platform, protocol version, content manifest/hash and build timestamp.
5. Build a runtime container image from the packaged output.
6. Scan and test the image; publish it to a private registry.
7. Provider deployment references an immutable image digest, never a mutable latest tag.

The final RunUAT BuildCookRun flags and target invocation must be generated from and verified against the installed UE 5.8 source/build environment. Do not paste a UE 5.9 recipe into a 5.8 release pipeline without testing.

### C. Linux toolchain and CI strategy

For UE 5.8 Linux x86_64:
- Use Epic's documented v26 clang 20.1.8-based cross-compile toolchain when cross-compiling from Windows.
- Epic's current requirements page states Linux cross-compilation is supported from Windows; macOS development uses native compilation.
- Native Linux build is an alternative for CI, using the matching engine toolchain/sysroot.
- Pin exact engine revision, toolchain version, SDK, base image digest and build scripts. Avoid unpinned system package upgrades in reproducible release builds.
- CI must produce a separate server artifact, run static/package checks, verify required maps/config files, inspect dynamic dependencies, and launch a smoke-test server.
- A successful package step is not proof of runtime compatibility with the selected container base image or hosting provider.

### D. Container image design

The container is a runtime package, not the Unreal Editor/build environment.

Requirements:
- Linux x86_64 image with the exact shared libraries required by the packaged server.
- Compatible glibc/sysroot and TLS certificate bundle for outbound authenticated HTTPS.
- Non-root runtime user; no root process.
- No Unreal Editor, compiler, source checkout, Git credentials, Steam Publisher Web API key, EOS client secret or backend master secret in the runtime image.
- Read-only root filesystem where practical; writable locations limited to explicit temporary/cache/log paths.
- Resource limits and process/file-descriptor limits set and measured.
- Logs to stdout/stderr or a bounded structured logging sink; avoid unbounded container-local log files.
- Container image is versioned by immutable digest and signed/verified in the release pipeline where supported.

Epic's UE 5.8 container overview distinguishes development images from runtime images and notes official container support is Beta. Unreal Containers' dedicated-server guide documents a minimal Linux runtime image pattern and explains that a headless Dedicated Server does not require GPU acceleration. Its examples are useful implementation references, but the sample's old engine/base-image versions must not be copied literally into PSZ.

Do not lock the production base to an old Debian image solely because it appears in an example. Select a maintained base that satisfies UE 5.8 binary dependencies and test it with the exact packaged server.

### E. UDP port and endpoint contract

- Unreal's common default game port is UDP 7777; the exact PSZ port must be configurable per deployment.
- Provider allocates an externally reachable endpoint and port. PSZ backend stores the exact public endpoint and protocol for the deployment.
- Container/server binds the provider-assigned port, passed as validated launch configuration (for example, a numeric -port argument where supported by the target).
- Only required game UDP ingress is opened. Backend management/readiness uses outbound HTTPS; it must not expose an inbound admin/RCON/shell port.
- If EOS/SDR/another relay is later selected, its required sockets/ports and transport behavior are a separate integration contract; do not assume the direct UDP port design automatically satisfies relay topology.
- Never hardcode 127.0.0.1 or a developer machine endpoint into a production deployment.
- EXPOSE 7777/udp in a Dockerfile is documentation metadata; it does not itself open a provider firewall, allocate a public port or guarantee reachability.
- Provider port mapping/host networking behavior must be tested. Unreal Containers recommends Linux host networking for UDP latency in relevant environments; Docker host networking shares the host network namespace and ignores port publishing flags. This is not universally available or necessarily appropriate for every managed hosting provider.
- Each concurrent server process needs an unambiguous port/endpoint allocation. If host networking is used, avoid collisions on the same host.

### F. Startup configuration and secret handling

At deployment time, server receives only the minimal scoped configuration required to boot:
- PSZ server-instance ID and match assignment reference.
- Immutable build/protocol identifiers.
- Map/mode and capacity, validated against backend allocation.
- Bind port and provider endpoint metadata.
- Short-lived, server-scoped bootstrap credential or equivalent workload identity.
- Non-secret feature flags/config version.

Secrets:
- Never bake secrets into the image, command line, source control, crash dump metadata or normal logs.
- Prefer provider secret injection or workload identity; if a bootstrap token is necessary, scope it to one server instance, one purpose and a short expiry, and exchange it for a rotatable server credential.
- Store only a verifier/hash where feasible; support revoke/rotate and prevent reuse across server instances.
- Do not give the server Steam Publisher Web API keys, user Steam tickets, EOS client secrets or broad backend service credentials.
- Reject unknown configuration keys and out-of-range port/capacity/map values.

### G. Readiness and health model

Do not equate container-running with game-ready.

Separate states:
1. PROCESS_STARTED: OS process exists.
2. ENGINE_INITIALIZED: Unreal runtime and required modules initialized.
3. MAP_LOADED: assigned map and game mode loaded successfully.
4. NETWORK_BOUND: game UDP socket bound to assigned port.
5. BACKEND_AUTHENTICATED: server proved its instance identity to PSZ backend.
6. MATCH_CONFIG_VALIDATED: match/build/protocol/capacity/config match backend allocation.
7. GAME_READY: server can safely accept reserved players.
8. DRAINING: no new player admission; existing match is being completed/closed.
9. STOPPED: process exited after final result/telemetry acknowledgement.

Readiness rules:
- Provider deployment state is infrastructure evidence only.
- A server-side C++ readiness reporter emits an authenticated outbound HTTPS status to PSZ backend after all readiness checks pass.
- Backend verifies instance credential, boot ID, deployment ID, match assignment, build/protocol, map/mode, port, capacity and expected lifecycle transition.
- Backend marks deployment joinable only after provider reachability checks and application-level readiness both succeed.
- Heartbeats carry monotonic sequence/boot ID and bounded telemetry; duplicates/replays are rejected or deduplicated.
- A missed heartbeat changes health state to suspect, then unhealthy after a configured threshold; one missed heartbeat must not instantly destroy an active match.
- Readiness timeout triggers bounded retry or match cancellation/reallocation; it must never hand clients an unready endpoint.

A generic TCP health probe is not sufficient proof for an Unreal UDP game server. Use a provider health check where available plus an authenticated application-level readiness/heartbeat protocol.

### H. Graceful shutdown and crash handling

Normal end-of-match shutdown:
1. Backend/match coordinator sends a signed, server-scoped drain request or the server independently reaches a validated match-end condition.
2. Server enters DRAINING and stops accepting new reservations/connections.
3. Server completes authoritative match-end processing and freezes the final result.
4. Server persists/reports the final result and required audit events to PSZ backend.
5. Server confirms no active players or unresolved result writes remain.
6. Server reports STOP_READY with final sequence/result ID.
7. Orchestrator/provider terminates the container/process.
8. Backend reconciles provider termination and marks the instance TERMINATED.

Forced termination:
- Docker's documented stop behavior sends SIGTERM, then SIGKILL after the grace period; the default Linux timeout is 10 seconds unless configured otherwise.
- PSZ must not assume Unreal automatically performs all match cleanup, result persistence or backend reporting on SIGTERM.
- Implement a platform-specific signal bridge that does minimal work in the OS signal context (set a safe shutdown flag/event only); perform Unreal object/gameplay teardown and network/backend operations on an appropriate engine thread.
- Configure provider/container termination grace period based on measured worst-case shutdown and result-persistence time, not the Docker default.
- If the process crashes or receives SIGKILL, treat the match result as potentially incomplete; reconcile server logs/telemetry and match state. Never fabricate a win/loss or silently mark a clean result.
- Persist critical result data before acknowledging shutdown; avoid depending on container writable filesystem after process exit.

No production-ready SIGTERM handler or Unreal shutdown hook has been implemented or tested in the repository. The exact UE 5.8 lifecycle hook and thread-safe signal integration require a source-level prototype.

### I. Network and security boundary

- Game traffic: client ↔ authoritative Dedicated Server over the selected gameplay transport.
- Control plane: server → PSZ backend over authenticated outbound HTTPS.
- Provider control plane: PSZ backend → provider API using provider credentials held server-side only.
- Do not expose a management listener on the game server's public interface.
- Do not trust source IP as server identity; authenticate workload identity and bind it to the registered deployment.
- Validate all boot configuration against backend allocation; clients cannot choose their match/server/capacity/endpoint.
- Redact auth tokens, provider metadata, player tickets, account identifiers and sensitive IP data from logs.
- Apply per-instance request quotas and replay protection to heartbeat/readiness endpoints.
- Enforce OS/container resource limits and avoid privileged mode, host PID namespace, Docker socket mounts and broad filesystem mounts.
- DDoS mitigation, UDP filtering, packet rate limits and provider network protections require provider-specific validation.

### J. Proposed PSZ C++ and backend components

Future UE server-side components (names are conceptual, not existing classes):
- UPSZServerBootstrapSubsystem: parses validated launch configuration and starts instance registration.
- UPSZServerIdentityComponent: holds the short-lived server workload identity and handles renewal/revocation.
- UPSZServerReadinessSubsystem: tracks engine/map/network/match readiness gates.
- UPSZServerHeartbeatSubsystem: emits monotonic authenticated heartbeats.
- UPSZServerDrainSubsystem: stops admission and coordinates safe match shutdown.
- UPSZServerResultReporter: retries idempotent final-result delivery and acknowledges persistence.
- UPSZServerBuildManifest: exposes immutable build/protocol/content identity.

Future backend/provider responsibilities:
- deployment request/status/terminate adapter;
- server bootstrap challenge/credential exchange;
- readiness and heartbeat validation;
- deployment state machine and reconciliation worker;
- match binding and reservation issue gate;
- result idempotency and crash recovery;
- provider spend caps, per-match cost attribution, usage telemetry and kill switch.

No class, route or provider adapter above is currently implemented.

### K. Required prototype and acceptance tests

Build/packaging:
- UE 5.8 Server target compiles for Linux x86_64 with pinned v26 toolchain.
- Packaged artifact starts on a clean supported Linux runtime image as non-root.
- All server maps load; client-only modules/assets are absent where expected.
- Build manifest and protocol mismatch are rejected.

Networking:
- Windows client connects to public Linux server over UDP.
- Android and iOS clients connect over real carrier/Wi-Fi networks; test NAT, IPv4/IPv6 and packet loss.
- Provider-assigned port and public endpoint are correct; no localhost fallback.
- Measure latency, packet loss, jitter, server tick stability and bandwidth at target player count.
- Verify no dependence on host networking if chosen provider does not support it.

Lifecycle:
- Cold start to GAME_READY latency measured over repeated launches.
- Invalid/expired bootstrap credential rejected.
- Duplicate/replayed heartbeat and readiness events handled idempotently.
- Wrong match/build/protocol/capacity binding rejected.
- Readiness timeout does not expose endpoint to clients.
- Normal drain persists result and exits before termination deadline.
- SIGTERM triggers safe shutdown; SIGKILL/crash is classified as abnormal.
- Backend outage during active match does not corrupt the match or silently create a false result.
- Provider termination confirmed; orphaned compute is reconciled and alerted.
- Resource exhaustion, malformed launch config, missing map, bind failure and backend auth failure produce explicit terminal states.

Security:
- No provider API keys or broad backend secrets in image/environment/logs.
- Server cannot impersonate another server instance.
- Client cannot set match/server identity or bypass admission.
- Only assigned UDP port is public; no shell/RCON/admin listener.
- Container runs non-root with least privilege and resource limits.

### L. Current implementation status and next gate

Current backend repository:
- Dedicated Server Registry domain/migration exists from earlier audit, but there is no complete provider deployment integration or UE server runtime.
- No UE project source or Linux Server target is present in this backend repository.
- No Dockerfile/image, Linux server artifact, readiness/heartbeat C++ subsystem, SIGTERM bridge, result reporter or provider adapter is present.
- No real UDP client/server test, container launch, cold-start benchmark, shutdown test or provider deployment has been performed.

Next gate:
1. Once the UE 5.8 project source and development PC are available, create and compile the real PlagueStrikeZombieServer.Target.cs.
2. Produce a minimal Linux x86_64 server build and run it locally/containerized.
3. Prove one Windows client connection, then Android and iOS device connections.
4. Add authenticated readiness/heartbeat and safe drain/result persistence.
5. Only then package/publish the immutable image and integrate one hosting provider.

Section status: research/design only. UE 5.8 remains the target. Linux x86_64 Dedicated Server + container is the proposed deployment shape, not a verified PSZ build. No provider, runtime base image, port mapping or shutdown mechanism has been selected/tested.

### Official and technical references reviewed

- Epic — UE 5.8 Build Tool Target Reference: https://dev.epicgames.com/documentation/unreal-engine/unreal-engine-build-tool-target-reference?application_version=5.8
- Epic — Linux Development Requirements (UE 5.7–5.8 toolchain row): https://dev.epicgames.com/documentation/en-us/unreal-engine/linux-development-requirements-for-unreal-engine
- Epic — UE 5.8 Containers Overview: https://dev.epicgames.com/documentation/unreal-engine/overview-of-containers-in-unreal-engine?application_version=5.8
- Epic — Dedicated Server setup guide surfaced for UE 5.9 (generic reference only; not treated as UE 5.8 verification): https://dev.epicgames.com/documentation/unreal-engine/setting-up-dedicated-servers-in-unreal-engine?application_version=5.9
- Epic — UE 5.8 command-line arguments reference: https://dev.epicgames.com/documentation/en-us/unreal-engine/unreal-engine-command-line-arguments-reference?application_version=5.8
- Unreal Containers — Dedicated Servers in Linux containers: https://unrealcontainers.com/docs/use-cases/dedicated-servers
- Docker — Host network driver: https://docs.docker.com/engine/network/drivers/host/
- Docker — docker container stop and signal/grace period: https://docs.docker.com/reference/cli/docker/container/stop/
- Microsoft PlayFab — Linux Unreal Dedicated Server setup (legacy reference; not used as a UE 5.8 compatibility guarantee): https://learn.microsoft.com/en-us/gaming/playfab/multiplayer/servers/server-sdks/unreal-gsdk/setting-up-a-linux-dedicated-server-on-playfab


---

## 20. Automated UE Dedicated Server build, artifact provenance, container publishing, release promotion and rollback audit

### A. Scope and repository boundary

This section designs the future delivery pipeline for the UE 5.8 Linux Dedicated Server. It does not turn the current backend repository into the game source repository.

Current repository facts:
- kira2000a00-art/Plague-Strike-Server is a private backend repository.
- Its current .github/workflows/ci.yml is a Node.js/PostgreSQL backend CI workflow. It runs checkout, Node setup, npm ci, typecheck, build, tests and a PostgreSQL backup/restore drill.
- The repository tree inspected for this audit contains no .uproject, Unreal *.Target.cs, Dockerfile or UE BuildGraph script.
- Therefore, adding a Linux UE build job to this backend CI would be incorrect: there is no UE project/source or engine installation in this repository to compile.
- The proposed game pipeline belongs in the future UE game repository. The backend repo may later receive a separate release/deployment workflow only when provider orchestration APIs exist.

No workflow or source file was modified for this section; research documentation only.

### B. Pipeline goals and trust boundaries

The pipeline must prove:
1. Which source commit and UE 5.8 engine/toolchain produced the server.
2. Which exact cooked content, server binary and protocol version are inside the package.
3. Which immutable container image contains that package.
4. Whether the image passed smoke tests, security checks and provenance verification.
5. Which exact image digest is deployed to each environment.
6. Which prior digest can be restored without rebuilding.

Build output must be immutable. A release is not “the latest image tag”; it is a signed/attested manifest that points to exact artifact hashes and an exact OCI image digest.

Separate trust zones:
- Pull request validation: untrusted source changes, no production secrets, no registry write, no deploy permissions.
- Trusted main-branch build: approved source commit, build artifact generation, restricted package publishing.
- Release promotion: a previously built digest is promoted, not rebuilt.
- Production deployment: isolated environment, least-privilege provider credentials, manual/automated policy gate, explicit audit record.

### C. Proposed pipeline stages

#### Stage 1 — Pull request validation (no publish/deploy)

Run on every PR:
- Validate C++ formatting/static checks and project metadata.
- Run backend-independent source checks and tests that do not require licensed UE binaries.
- Validate .Target.cs, BuildGraph scripts, Dockerfile, launch config schema and release-manifest schema.
- Run dependency and secret scanning.
- If a secure UE build runner is available, run a bounded compile/cook smoke test; do not expose secrets or a privileged persistent self-hosted runner to arbitrary PR code.
- Never publish a production-tagged image or deploy a match server from a pull request.

A PR workflow must have read-only token permissions by default. Build/test jobs should not receive packages: write, id-token: write, provider secrets or deployment-environment access.

#### Stage 2 — Trusted Linux Server build

On an approved push to main or a manually approved build:
1. Checkout the exact commit SHA.
2. Select the pinned UE 5.8 source/build installation and exact Linux toolchain.
3. Validate engine version and toolchain manifest before building.
4. Build the actual PlagueStrikeZombieServer Linux x86_64 Server target.
5. Cook/stage the server-required content.
6. Run package validation and launch a smoke-test server.
7. Create a checksummed archive and build manifest.
8. Upload a temporary CI artifact for downstream jobs.

Do not install an arbitrary “latest Unreal Engine” in CI. The engine revision, toolchain and build scripts must be pinned and recorded. UE source availability/licensing and runner capacity must be resolved before selecting the runner model.

#### Stage 3 — Artifact manifest and integrity

Each server artifact should carry a machine-readable manifest with at least:
- game: Plague-Strike Zombie
- engine_version: exact UE version and source changelist/commit where available
- source_commit: full game repository commit SHA
- server_target: Linux x86_64 Dedicated Server
- build_id: immutable unique build identity
- release_version: human-readable release tag, when applicable
- protocol_version: server/client network protocol compatibility
- content_manifest_hash: hash of cooked content manifest
- artifact_sha256: archive checksum
- toolchain_id: exact compiler/SDK/toolchain version
- built_at: UTC timestamp
- workflow_run: GitHub Actions run URL/ID

A suitable version identity is a release version plus source commit, for example 1.2.0+short-commit for display and the full commit SHA/build ID for machine identity. The example is illustrative, not an adopted PSZ version scheme.

Do not use timestamps or mutable branch names as the only build identity. Two builds from different commits must never share the same immutable build ID.

#### Stage 4 — Container image build and registry publish

After server artifact validation:
- Build a minimal Linux runtime image containing only the packaged server and required runtime libraries.
- Add OCI labels such as source repository, source commit, version and build URL.
- Push to a private OCI registry (GHCR is a candidate because the source is already on GitHub; provider-specific registry support must also be checked).
- Publish immutable tags such as sha-<commit> and a release tag such as v1.2.0.
- Capture the registry-returned sha256 image digest.
- Deployment systems must use image@sha256:..., not latest, main, or an unqualified mutable tag.
- Never rebuild an image during staging-to-production promotion; promote the exact tested digest.

A tag is a human-friendly pointer. The digest is the immutable content identity used for deployment and rollback.

GitHub's Container Registry documentation supports pulling by digest and publishing through Actions with GITHUB_TOKEN/packages: write, subject to package/repository association and permissions.

#### Stage 5 — SBOM, vulnerability scan and provenance

For each release candidate:
- Generate an SBOM for the server runtime image and, where practical, the packaged server artifact.
- Scan the image and dependencies for known vulnerabilities.
- Record findings and define a reviewed exception process; do not silently ignore critical/high findings.
- Generate build provenance linking source commit, workflow, repository, environment and artifact/image digest.
- Verify provenance before the deploy job accepts an image.
- Retain the manifest, SBOM, scan report, attestation and digest in the release record.

GitHub Artifact Attestations can establish provenance and can include SBOM attestations. However, GitHub's current documentation states that artifact attestations for private/internal repositories require GitHub Enterprise Cloud; public repositories have broader plan availability. This PSZ backend repository is private, and the user's GitHub plan/eligibility has not been verified. Therefore, GitHub Artifact Attestations must be treated as plan-gated, not assumed available.

If GitHub's built-in attestation feature is unavailable for the private game repository's plan, evaluate keyless Cosign signing using GitHub Actions OIDC and Sigstore, then verify signer identity, workflow identity, repository, source ref and image digest at deployment. Do not use a long-lived private signing key stored as an ordinary repository secret unless a separate key-management design justifies it.

#### Stage 6 — Staging deployment

- Deploy the exact image digest to a non-production environment.
- Verify provider deployment, server process readiness, authenticated PSZ registration, match configuration, UDP reachability and client admission.
- Run a controlled smoke match with the candidate client build.
- Verify logs, result persistence, shutdown and provider termination.
- Record the digest and test evidence in the release manifest.
- A successful container start alone is not a passing staging test.

#### Stage 7 — Production promotion

- Promote the same already-tested digest; do not rebuild.
- Require a protected production environment and an explicit approval gate where supported by repository plan/settings.
- Serialize production deployments so two releases cannot race.
- Deploy only to new match allocations or drain eligible idle servers; do not replace a server in the middle of an active match.
- Keep previous server instances alive until their matches finish, subject to a strict maximum lifetime and security policy.
- New matches use the new approved build; existing matches finish on their assigned build.
- If the new build fails readiness or health checks, stop assigning it and return new allocations to the previous known-good digest.

GitHub Environments support environment-specific secrets and deployment protection rules; availability of required reviewers/protection features differs for private repositories by plan. Concurrency groups can serialize deployments. Do not assume required-reviewer gates are available until plan/settings are checked.

### D. Runner strategy for Unreal Engine

The existing backend CI uses ubuntu-latest for Node/PostgreSQL work. That does not mean it can build UE 5.8 Linux Dedicated Server.

Runner options:
1. GitHub-hosted runner with a prepared engine installation: simplest operationally if runner disk, RAM, CPU, build duration and licensing/source availability are sufficient. Do not assume standard hosted images contain UE 5.8.
2. Ephemeral self-hosted runner: a clean, disposable runner provisioned for a trusted build, with the approved UE 5.8 source build/toolchain preinstalled or securely fetched. Tear it down after the build. This reduces long-lived runner compromise risk but requires infrastructure work and compute cost.
3. Persistent self-hosted workstation runner: possible for a solo developer's development PC, but it must not execute arbitrary fork/PR workflows, hold production provider secrets or expose the workstation to untrusted build scripts. It is online only when builds are needed and consumes local resources during builds.

Recommended future approach:
- Keep ordinary backend CI on GitHub-hosted runners.
- First benchmark one real UE 5.8 Linux Server build on the development PC.
- Measure peak RAM, disk, CPU, build duration and artifact size.
- Only then choose hosted vs ephemeral self-hosted runner economics.
- Never create a permanent cloud build machine before the build workload is known.

### E. Release and compatibility policy

Server release and client release are related but separate:
- Steam PC client updates are distributed through Steam.
- Android/iOS client updates are distributed through their app stores.
- The Linux Dedicated Server image is deployed by PSZ hosting orchestration.
- A server image update does not update client applications on devices.

Every release must declare a compatibility policy:
- Exact protocol compatibility or an explicit supported protocol range.
- Required client minimum version.
- Server build ID and content manifest hash.
- Matchmaking must not mix incompatible client/server builds.
- Server admission independently validates protocol/build compatibility.
- Critical security updates can block old server builds from receiving new matches; existing matches require a defined drain/cancel policy.

Prefer a coordinated release manifest that references PC client, Android client, iOS client, Linux server and backend API compatibility. Do not assume all platforms ship simultaneously; mobile store review delays can create version skew. Matchmaker should route only compatible clients to compatible server builds.

### F. Safe rollback design

Rollback is not “rebuild old source and hope it matches.” It means re-deploying a previously verified immutable image digest.

Required record per deployment:
- deployment ID and provider deployment ID;
- environment and region;
- exact image digest;
- source commit and release/build ID;
- protocol/content manifest;
- rollout timestamp and operator/automation identity;
- health/test status;
- previous known-good digest;
- rollback reason and result.

Rollback sequence:
1. Stop allocating new matches to the failing release.
2. Preserve active matches if gameplay/security integrity remains safe; otherwise use explicit cancellation/recovery policy.
3. Point new allocations to the previous known-good digest.
4. Start a replacement deployment and wait for authenticated GAME_READY.
5. Re-enable match assignment only after staging/health gates pass.
6. Terminate failed idle deployments and reconcile provider billing.
7. Preserve failed release logs, digest, manifest and incident record.

Database migrations require separate forward/backward compatibility planning. Do not automatically reverse production schema migrations as part of a server-image rollback. Prefer expand/contract migrations and version-compatible APIs. The game server should not own or execute destructive backend database migrations.

### G. Security controls for the CI/CD chain

- Default workflow permissions to contents: read; grant packages: write, id-token: write, attestations: write only to the specific publishing/attestation job that needs them.
- Pin third-party GitHub Actions to verified full-length commit SHAs or use a vetted workflow dependency lockfile where supported.
- Do not run privileged publish/deploy jobs on pull_request_target with untrusted checkout code.
- Do not expose provider secrets to PR builds, forks, untrusted branches or UE build scripts that do not need them.
- Use GitHub OIDC federation for provider credentials where the provider supports it; scope the trust policy to exact repository, workflow/ref/environment claims.
- Separate build, image-publish, staging-deploy and production-deploy permissions.
- Protect release tags and production environments; restrict deploy refs to approved branches/tags.
- Use immutable digests, provenance verification, SBOM and vulnerability gates.
- Avoid latest tags as deployment selectors.
- Do not let a game-server container pull arbitrary images or execute a mutable remote update script.
- Keep provider API credentials in a deployment job/secret manager, never in the image, artifact, client, UE config or build logs.
- Audit all deployment actions and keep an append-only release/deployment record.

### H. GitHub artifact retention and registry policy

- GitHub Actions artifacts are temporary CI handoff objects, not the permanent production game-server distribution channel.
- Current GitHub documentation describes a default 90-day retention for Actions artifacts and a configurable retention window up to 90 days for public repositories; private repository maximum depends on policy/plan (up to 400 days in current docs).
- GitHub's upload-artifact action documents immutable artifacts from v4 onward; current action documentation shows v7. Pin the exact action commit in the eventual workflow rather than copying a mutable tag blindly.
- Keep release images in a registry and maintain an explicit retention/cleanup policy. Preserve current production digest and at least one known-good rollback digest; do not delete images referenced by active deployments or supported rollback records.
- Registry storage, egress, retention and package visibility costs must be checked against current GitHub/provider terms before selecting GHCR as the permanent distribution registry.

### I. Proposed workflow separation (conceptual, not ready-to-run YAML)

1. server-pr-validation: static checks, config validation, tests; no secrets, no image publish.
2. server-build: trusted main/tag only; pinned UE 5.8/toolchain; Linux Server compile/cook/package; manifest + checksums.
3. server-image-publish: build runtime image, push immutable SHA/release tags, capture digest.
4. server-security-provenance: SBOM, scan, signing/attestation, verify.
5. server-staging-deploy: deploy exact digest; test authenticated readiness, UDP, admission, result persistence, shutdown.
6. server-release-approval: release manifest and protected environment approval.
7. server-production-promote: promote same digest; no rebuild; new matches only.
8. server-rollback: select previously approved digest, stage/verify, then direct new matches to it.

These are conceptual workflow boundaries. Do not create a workflow file until the actual UE project repository, runner, engine source/build, provider adapter and release credentials are available.

### J. Repository-specific findings and limitations

- The inspected backend .github/workflows/ci.yml is a backend CI workflow and currently grants contents: read; it does not build Unreal or publish containers.
- The inspected backend repository is private. GitHub Artifact Attestations for private/internal repositories are plan-gated to GitHub Enterprise Cloud according to current GitHub docs; eligibility has not been confirmed.
- No UE game repository path, .uproject, server target, BuildGraph script, Dockerfile, GHCR package, signing workflow, release manifest or deployment environment was found in this backend repository.
- No provider credentials, OIDC trust relationship, registry package, production environment or rollback deployment exists in this repository.
- No UE build, artifact upload, image push, signing, SBOM scan, staging deployment or rollback test has been performed.

### K. Recommended implementation order

1. Keep this research PR documentation-only; do not alter the backend CI workflow to pretend it builds the game.
2. When the game repository is available, create the UE 5.8 Linux Server target and deterministic local build script first.
3. Build the server locally and record actual build time, disk/RAM usage and artifact size.
4. Create a trusted build runner; test a repeatable build from a clean checkout.
5. Add artifact manifest/checksum and temporary CI artifact upload.
6. Create minimal runtime container and verify non-root startup/readiness.
7. Publish to a private registry under immutable commit tag; capture digest.
8. Add SBOM/security scan and a provenance/signature mechanism compatible with the repository plan.
9. Deploy the exact digest to a test provider deployment and run lifecycle/network acceptance tests.
10. Add protected staging/production promotion, match-bound rollout, deployment history and digest rollback.
11. Add automatic cleanup only after retention guarantees for active and rollback digests are defined.

Section status: research/design only. No workflow, game repository, build runner, registry, image, signing key, deployment or rollback has been created. The current backend CI remains unchanged.

### Official references reviewed

- Epic — UE 5.8 Build Tool Target Reference: https://dev.epicgames.com/documentation/unreal-engine/unreal-engine-build-tool-target-reference?application_version=5.8
- Epic — Build Operations / BuildCookRun (documentation surfaced for UE 5.9; generic stage model only, not a verified UE 5.8 command recipe): https://dev.epicgames.com/documentation/unreal-engine/build-operations-cooking-packaging-deploying-and-running-projects-in-unreal-engine?application_version=5.9
- Epic — Dedicated Server setup (UE 5.9; generic reference only): https://dev.epicgames.com/documentation/unreal-engine/setting-up-dedicated-servers-in-unreal-engine?application_version=5.9
- GitHub — Artifact attestations: https://docs.github.com/en/actions/concepts/security/artifact-attestations
- GitHub — Using artifact attestations to establish provenance: https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/use-artifact-attestations
- GitHub — actions/attest: https://github.com/actions/attest
- GitHub — actions/upload-artifact: https://github.com/actions/upload-artifact
- GitHub — Container registry: https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry
- GitHub — Secure use reference / pin actions: https://docs.github.com/en/actions/reference/security/secure-use
- GitHub — Deployment environments: https://docs.github.com/en/actions/concepts/workflows-and-actions/deployment-environments
- GitHub — Manage deployments: https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments
- Docker — GitHub Actions cache: https://docs.docker.com/build/ci/github-actions/cache
- Sigstore — Signing containers with keyless OIDC: https://docs.sigstore.dev/cosign/signing/signing_with_containers/


---

## 21. Unified release manifest, platform build identity and client/server compatibility policy

### A. Objective and governing rule

PSZ needs one release-control plane across Windows/Steam, Android, iOS, Linux Dedicated Server and PSZ Backend, while retaining separate platform-specific binaries and distribution channels.

The shared release identity must not imply that all platforms ship simultaneously or share the same binary. Store review, staged rollout and client installation timing are outside PSZ's direct control.

Core rule:
- A release manifest describes an approved set of compatible artifacts.
- Every installed client reports its actual platform build and compatibility identifiers.
- Every server reports its actual server build, protocol and content compatibility identifiers.
- PSZ Backend/matchmaker selects only an explicitly allowed client/server combination.
- The Dedicated Server independently validates the authenticated player's assigned match and protocol before admission.
- Unknown, revoked, unsupported or mismatched versions fail closed for new official matches.

Do not use a marketing version string (for example, 1.2.0) as the sole compatibility or security control.

### B. Version dimensions

Use separate identifiers with non-overlapping meanings:

1. release_id: immutable PSZ release-catalog identifier shared by a coordinated release train.
2. client_semver: user-facing application version (SemVer-style, e.g. 1.2.0); not a security credential.
3. platform_build_id: platform-specific immutable build identifier:
   - Steam: Steam AppID + branch + Steam BuildID, plus source commit/build manifest.
   - Android: package name + versionCode + versionName + artifact hash.
   - iOS: bundle identifier + CFBundleShortVersionString + CFBundleVersion + App Store build identity where available.
4. server_build_id: immutable Linux Dedicated Server build identity.
5. server_image_digest: exact OCI image digest deployed for that server build.
6. protocol_id: explicit PSZ gameplay wire-protocol identifier; exact-match by default.
7. protocol_compatibility_group: optional reviewed compatibility group only if compatibility tests prove multiple protocol builds interoperable.
8. content_schema_id: version for replicated gameplay/content data structures and serialization semantics; separate from cosmetic asset package version.
9. backend_api_contract: declared minimum and maximum supported backend API contract versions, or a single exact contract version if ranges cannot be safely supported.
10. feature_capabilities: explicit capability identifiers, not arbitrary client claims. Backend derives trusted capability policy from registered build metadata.
11. engine_build: exact UE version/changelist and build configuration for diagnostics and reproducibility.
12. source_commit, artifact_sha256, toolchain_id, built_at, provenance/attestation reference.

Platform-native identifiers are not interchangeable:
- Steam BuildID is not the PSZ release ID or gameplay protocol ID.
- Android versionCode is a store update ordering value, not a network protocol.
- iOS build number is not a server compatibility guarantee.
- Container digest identifies the exact server image, not the client/server protocol.
- EOS PUID/session ID and SteamID are identity/session references, not build identifiers.

### C. Canonical release manifest

Proposed conceptual JSON document (schema must be versioned and validated before implementation):

\`\`\`json
{
  "manifest_schema": 1,
  "release_id": "psz-release-2027-0001",
  "channel": "production",
  "release_state": "approved",
  "created_at": "2027-01-15T12:00:00Z",
  "artifacts": {
    "windows_steam": {
      "app_id": "<configured Steam AppID>",
      "branch": "public",
      "steam_build_id": "<Steam BuildID>",
      "client_version": "1.0.0",
      "source_commit": "<full commit SHA>",
      "artifact_sha256": "<hash>"
    },
    "android": {
      "package_name": "<configured application ID>",
      "version_code": "<integer>",
      "version_name": "1.0.0",
      "artifact_sha256": "<hash>"
    },
    "ios": {
      "bundle_id": "<configured bundle ID>",
      "version": "1.0.0",
      "build_number": "<build number>",
      "artifact_sha256": "<hash>"
    },
    "linux_server": {
      "server_build_id": "<immutable build ID>",
      "image_digest": "sha256:<digest>",
      "engine_build": "UE-5.8-<exact changelist>",
      "source_commit": "<full commit SHA>",
      "artifact_sha256": "<hash>"
    }
  },
  "compatibility": {
    "protocol_id": "psz-net-1",
    "protocol_compatibility_group": "psz-net-1",
    "content_schema_id": "psz-content-1",
    "backend_api_min": 1,
    "backend_api_max": 1,
    "minimum_client_builds": {
      "windows_steam": "<registered build identity>",
      "android": "<registered build identity>",
      "ios": "<registered build identity>"
    },
    "allowed_server_builds": ["<registered server build identity>"]
  },
  "rollout": {
    "matchmaking_enabled": false,
    "minimum_client_policy": "block_unsupported",
    "regions": [],
    "cohort": "internal"
  }
}
\`\`\`

All placeholder values above are illustrative and are not real PSZ AppIDs, package IDs, build numbers, hashes or release decisions. Production manifest must be generated by trusted release automation, validated against a strict schema, signed/attested, stored immutably and referenced by digest.

### D. Compatibility matrix and admission rules

Backend maintains an explicit compatibility matrix rather than inferring compatibility from version ordering.

At minimum, evaluate:
- platform and registered platform build;
- client protocol ID and compatibility group;
- client content schema;
- server build ID, server protocol and server content schema;
- backend API contract;
- required feature capabilities;
- release state and revocation status;
- region/mode availability.

Default policy:
- Exact protocol match.
- Exact content schema match where replicated data or gameplay semantics can differ.
- Backend API contract must fall inside the server/client-supported range.
- Only server builds explicitly approved for the requested release/channel can receive new matches.
- Unknown build IDs are rejected for official matchmaking.
- A client-supplied version string is telemetry only until verified against trusted platform/build evidence or registered client attestation. Never treat a freely editable client string as proof of a genuine binary.
- Client cannot choose its server build, protocol group, match ID, region entitlement or compatibility override.
- Dedicated Server receives a server-scoped trusted allocation and validates the protocol/build and one-time admission grant itself; Backend compatibility approval does not replace server-side admission checks.

Do not introduce broad backward compatibility preemptively. Add a compatibility-group exception only after automated integration tests cover every supported client/server pair and a release owner explicitly approves it.

### E. Release states and lifecycle

Proposed release state machine:
- DRAFT: manifest being assembled; no matchmaking.
- BUILT: artifacts and hashes exist; not yet security/test approved.
- VERIFIED: build provenance, checksums, SBOM/security checks and required test evidence passed.
- STAGING: deployed to test environment; no public production assignment.
- APPROVED: authorized for production rollout but not necessarily enabled in every region.
- CANARY: limited production cohort/region receives new matches.
- ACTIVE: approved for normal new-match assignment.
- PAUSED: no new assignments; existing matches may finish if safe.
- DEPRECATED: replacement exists; no new matches except explicitly grandfathered policy.
- REVOKED: security/critical integrity issue; no new admission, with explicit active-match response policy.
- RETIRED: no longer supported or deployed.

Every transition must be authorized, timestamped, reason-coded and append-only audited. A release cannot jump from DRAFT directly to ACTIVE. A revoked server build must not re-enter service merely because an old image digest is still available.

### F. Rollout by distribution channel

#### Steam / Windows
- Use Steam branches for internal, closed beta and public release channels.
- Steam branch identifies a distribution track; Steam BuildID identifies the build set live on that branch.
- PSZ release catalog separately maps the Steam BuildID to client protocol, content schema, server build and Backend contract.
- Promote a tested build to the public branch only after release approval.
- Steam branch selection is a distribution mechanism, not a matchmaking compatibility policy.

Valve documents public/private branches and notes that a build must be manually set live on the default branch. Steam's ISteamApps exposes beta branch BuildID information.

#### Android / Google Play
- Use internal/closed testing before production.
- For subsequent app updates, use staged rollout where appropriate and monitor crash/ANR and feedback.
- Google Play can halt a staged rollout; users already receiving a release may remain on that version.
- First production release does not support staged rollout in the same way as an update.
- PSZ Backend must continue supporting the old client only while its compatibility entry remains approved; once disabled, unsupported clients are blocked from new official matches with a clear update-required response.

#### iOS / App Store
- Use TestFlight/internal testing before App Store release.
- Apple phased release for app updates is a seven-day schedule for automatic updates: 1%, 2%, 5%, 10%, 20%, 50%, 100%.
- Users can manually download the update during phased release, so actual installed versions will not follow a strict cohort boundary.
- Apple permits pausing phased release for up to 30 days; this is a store distribution control, not a server-side rollback.
- PSZ must tolerate old and new approved clients coexisting during the rollout window, or deliberately block the old version after a communicated cutoff.

Store staged rollout percentages are not reliable PSZ canary cohorts for matchmaker assignment. PSZ canary policy must be based on the actual registered client build/version and server allocation; store rollout and backend rollout are separate controls.

### G. Rollout sequence and gates

Proposed controlled rollout:
1. Build all intended artifacts and generate the release manifest.
2. Verify hashes, provenance/signature, SBOM, vulnerability scan and source/toolchain identity.
3. Run automated protocol compatibility matrix tests against candidate clients and server.
4. Deploy candidate server image to staging and complete real client/server smoke matches.
5. Release platform clients to internal/test channels.
6. Enable a small PSZ-controlled canary cohort/region for new matches, using only the exact tested manifest.
7. Monitor server crash rate, failed joins, handshake failures, tick stability, latency, packet loss, backend errors, result persistence and disconnect rate.
8. Pause rollout on predefined thresholds; stop new matches on the failing server build.
9. Expand cohort/regions only after a review gate.
10. Promote the same verified server image digest; do not rebuild between staging and production.
11. Mark previous release deprecated after its supported client population and active matches are drained.
12. Retire old artifacts only after retention and rollback windows expire.

The actual canary percentages and thresholds are not chosen in this audit. They must be based on expected population and observed telemetry, not invented fixed numbers.

### H. Version mismatch behavior

Define machine-readable rejection reasons:
- CLIENT_BUILD_UNKNOWN
- CLIENT_BUILD_REVOKED
- CLIENT_UPDATE_REQUIRED
- PROTOCOL_MISMATCH
- CONTENT_SCHEMA_MISMATCH
- SERVER_BUILD_NOT_APPROVED
- BACKEND_API_INCOMPATIBLE
- RELEASE_PAUSED
- REGION_NOT_ENABLED

Client-facing UI should translate these into concise localized messages and, where available, open the relevant official store update page. Do not expose internal security rules, secrets, full server topology or anti-cheat details.

Before match admission:
- Backend checks client build registration and policy.
- Matchmaker chooses an explicitly compatible server build.
- Reservation/grant binds account, match, server, release, protocol and expiry.
- Dedicated Server verifies the grant and its own allocation, then checks protocol/build compatibility before spawning a player.
- If any required metadata is missing or contradictory, reject admission; never silently downgrade protocol or fall back to P2P/listen-server.

During an active match:
- Do not hot-swap server binary or mutate protocol.
- Keep the match on its assigned immutable server build if it remains safe.
- If the build is revoked for a critical security/integrity issue, execute the documented emergency cancellation/evacuation policy rather than pretending the match can safely continue.

### I. Rollback and compatibility retention

Server/backend rollback:
- Stop assigning new matches to the bad server build.
- Route new matches to the previous approved server image digest and compatible release manifest.
- Preserve active matches where safe.
- Do not automatically roll back destructive database migrations; use expand/contract schema changes and backward-compatible API windows.
- Retain prior signed manifests, SBOMs, image digests and provenance records.

Client rollback:
- Steam users may use an approved beta branch only if deliberately published and supported; do not assume ordinary public users can be silently downgraded.
- Google Play and Apple App Store rollouts can be halted/paused, but an already-installed client is not automatically reverted to an older version.
- A client hotfix requires a new store build and review/distribution process.
- Backend may temporarily continue to allow a previous client build only if its protocol/security policy remains approved.
- If old client build is unsafe or incompatible, block new official matches and show an update-required message; never weaken server admission to accommodate it.

### J. Backend data model and API design (proposed, not implemented)

Potential tables/entities:
- release_manifests: immutable manifest identity, schema version, digest, signature/provenance reference, state, created/approved/revoked timestamps.
- release_artifacts: platform, artifact type, platform-native build ID, source commit, artifact hash, image digest, protocol/content/backend compatibility fields.
- release_compatibility_rules: explicit client-build/server-build compatibility relation, region/mode, effective time, approval/revocation.
- release_rollouts: manifest, channel, region/cohort, percentage or explicit allowlist, state, start/pause/resume/end.
- release_deployments: provider deployment ID, region, server build/image digest, readiness state, rollout linkage.
- release_audit_events: actor, action, previous/new state, reason, timestamp, immutable metadata.
- client_build_observations: bounded, privacy-minimized observed build identity and platform; do not use this table as sole proof of binary integrity.

Potential APIs:
- GET /v1/releases/current?platform=...&channel=... — public-safe latest supported release metadata.
- POST /v1/releases/client-report — client reports installed version/build for diagnostics; untrusted until validated.
- Internal authenticated POST /v1/releases/manifests — publish verified manifest.
- Internal authenticated POST /v1/releases/{id}/approve, /pause, /revoke.
- Internal authenticated POST /v1/releases/compatibility-rules.
- Matchmaker-only query for eligible server builds and exact client/server compatibility.
- Server-authenticated heartbeat includes immutable server build ID, image digest/build manifest ID and protocol ID.

No public API should accept client-supplied arbitrary compatibility overrides. Administrative mutations require privileged role, step-up authentication where available, strict audit and deny-by-default authorization.

### K. Client update enforcement and availability policy

- Client may fetch a signed/public-safe release metadata document to display update availability.
- Do not build an unrestricted in-game binary updater that downloads and executes arbitrary PC code; use Steam and the official mobile stores for client binaries.
- Server containers update only through the trusted deployment pipeline and provider control plane.
- Separate update_recommended from update_required.
- A client can continue to use non-critical menus/offline/training features where safe, even if it is blocked from official online matches.
- Critical security revocation may block online access immediately; communicate the reason without disclosing exploit details.
- Do not promise instant store updates: store review, staged rollout and user update settings create version skew.

### L. Required tests and acceptance criteria

Manifest:
- Reject missing/unknown schema versions, duplicate artifact identities, malformed hashes, mutable image tags, invalid protocol IDs and unsigned/untrusted manifests.
- Verify manifest signature/provenance and every artifact hash.
- Ensure the manifest's image digest maps to the expected server build and source commit.
- Ensure platform-native build identifiers cannot collide across platforms.

Compatibility:
- Test every allowed client platform/build against every allowed server build.
- Reject mismatched protocol, content schema, backend API contract, unknown/revoked builds and unsupported region/mode.
- Verify client-reported strings cannot override trusted build registry.
- Verify server validates allocation and one-time admission grant independently.
- Test rollback to previous approved server digest without database schema downgrade.
- Test active-match handling during pause, deprecation and critical revocation.

Rollout:
- Steam branch promotion maps to correct Steam BuildID.
- Android staged rollout halt/resume does not cause unsupported clients to be silently admitted.
- iOS phased release coexistence is handled; manually updated users are not assumed to follow random automatic-update cohorts.
- Canary pause stops new assignments while active matches follow policy.
- Failed readiness/crash/handshake thresholds prevent expansion.
- Store rollout and PSZ backend rollout remain independently controllable.

Operations:
- Audit all manifest approvals, compatibility changes, rollouts, pauses, revocations and rollbacks.
- Ensure no secrets or private endpoints appear in public manifest.
- Ensure manifest and deployment history are retained for the defined rollback/support window.

### M. Repository-specific status and implementation boundary

Current backend repo has no release manifest/catalog, client build registry, compatibility matrix, rollout controller, release APIs or version admission integration identified in the previous source audits.
- The existing reservation/admission design can be extended to bind release/protocol/server build metadata, but it does not currently implement this release policy.
- Current Steam authentication verifies a Steam identity, not a cryptographically trustworthy game binary version.
- No Android/iOS app identifiers, store build numbers, Steam AppID or production release IDs are configured in the audited repository.
- No UE client/server build, real protocol matrix test, store staged rollout, App Store phased release, production canary or rollback test has been performed.
- This section is a design proposal, not an implemented release system.

Implementation order:
1. Define and validate a versioned release-manifest schema in the future game/release repository.
2. Generate manifests from the CI pipeline in section 20 and bind every artifact hash/digest to its source commit.
3. Add immutable backend release catalog and admin-only approval/revocation.
4. Add explicit client/server compatibility registry and matchmaker selection.
5. Bind release/protocol/server build fields into reservation grants and server admission.
6. Add version mismatch response codes and localized client update UI.
7. Test compatibility matrix across Windows, Android, iOS and Linux server.
8. Add canary rollout, monitoring, pause and rollback only after reliable telemetry and provider lifecycle controls exist.

Section status: research/design only. No release schema, migration, API, workflow, store release, compatibility enforcement, canary or rollback has been implemented or tested.

### Official references reviewed

- Epic — Network Version and Determining Network Compatibility (FNetworkVersion overrides and compatibility behavior): https://dev.epicgames.com/community/learning/knowledge-base/7yB9/unreal-engine-network-version-and-determining-network-compatibility
- Epic — UE 5.8 Command-Line Arguments Reference (networkversionoverride reference): https://dev.epicgames.com/documentation/en-us/unreal-engine/unreal-engine-command-line-arguments-reference?application_version=5.8
- Valve — Steamworks Branches (Betas): https://partner.steamgames.com/doc/store/application/branches
- Valve — ISteamApps (GetBetaInfo / branch BuildID): https://partner.steamgames.com/doc/api/isteamapps
- Google Play — Prepare and roll out a release: https://support.google.com/googleplay/android-developer/answer/9859348
- Google Play — Release app updates with staged rollouts: https://support.google.com/googleplay/android-developer/answer/6346149
- Apple — Release a version update in phases: https://developer.apple.com/help/app-store-connect/update-your-app/release-a-version-update-in-phases
- Apple — App Store Version Phased Releases API: https://developer.apple.com/documentation/appstoreconnectapi/app-store-version-phased-releases
- Apple — PhasedReleaseState: https://developer.apple.com/documentation/appstoreconnectapi/phasedreleasestate


## 22. Cross-platform gameplay anti-cheat, behavioral detection, evidence and false-positive controls

### A. Scope and security objective

This section extends the earlier backend/client-trust audit. It distinguishes four separate controls:
1. Server-authoritative gameplay rules: the primary protection against impossible or unauthorized game state.
2. Server-derived behavioral detection: identifies patterns that warrant investigation; it is not itself proof of cheating.
3. Client integrity / commercial anti-cheat: defense-in-depth on supported platforms, never the authority for health, damage, movement or match outcomes.
4. Human-reviewed sanctions and appeal: controls the impact of detection errors.

The target product has Windows PC, Android and iOS clients and a Linux Dedicated Server. A PC-only anti-cheat cannot be the universal foundation for this cross-platform game.

### B. Primary control: authoritative simulation and intent validation

The client may request an action; it must not authoritatively declare its result. The Dedicated Server owns canonical gameplay state and independently validates each request against the current replicated/server-side state.

| Action family | Server-side validation requirements | Canonical server-owned result |
|---|---|---|
| Movement / jump | Possession, movement mode, allowed acceleration and speed envelope, stamina/status modifiers, collision, ground/air state, jump availability, server time and bounded tolerance for network delay | Position, velocity, movement mode, landing and movement consequences |
| Fire / reload | Weapon ownership/equip state, alive state, ammo, reload state, fire mode, cadence, cooldown, server-side shot sequence, permitted aim input, weapon spread/recoil model | Ammo consumption, accepted shot, next-fire time, projectile/trace simulation |
| Hit / damage | Accepted server shot, authoritative origin and direction, server collision/LOS, range, material/penetration rules, target state and team rules | Hit result, damage, health, death and assists |
| Inventory / equipment | Ownership, slot compatibility, round phase, purchase/usage rules, cooldown, charges and transaction idempotency | Inventory, equipment charges and item effects |
| Grenades / mines / abilities | Ownership, valid state, cooldown, placement constraints, collision, fuse and server simulation | Spawn, detonation, effect, damage and removal |
| Infection / teams / objectives | Current round phase, role, distance, interaction state, objective ownership, allowed transitions and server timer | Infection, team/role changes, objective progress and round outcome |
| RPC / request envelope | Caller ownership, allowed actor/component, rate and burst limits, payload size/range, sequence/replay, server state and permission | Accepted/rejected request and security event |

A client-reported hit, damage number, health value, ammo count, inventory grant, infection result or round result is never accepted as final authority. Client prediction may be used for responsiveness, but the server reconciles it against canonical state.

Validation must be game-rule aware. A movement envelope must account for legitimate mechanics such as air-strafing, manual bhop, long-jump, knockback, freeze effects, slopes, collision corrections and latency. A generic fixed maximum-speed check would incorrectly flag intended movement or network correction.

For shooting, server validation must use the actual weapon configuration and simulation rules. It must not infer cheating merely from a high hit rate, headshot ratio or fast reaction in isolation.

Epic's Unreal documentation describes the server as authoritative for the true game state and clients as approximations through replication. Valve's Steamworks anti-cheat guidance also recommends server-run game state and authoritative player position/state to reduce speed-hack and god-mode opportunities. These are architecture principles, not proof that the current repository implements gameplay validation.

### C. Detection architecture: evidence before punishment

Use a layered decision pipeline:

1. **Validate and normalize:** reject malformed, unauthorized, stale, replayed or impossible requests at the server boundary.
2. **Record server-derived facts:** capture bounded events such as accepted/rejected action, authoritative position/velocity, weapon state, shot timing, server hit result, relevant latency/jitter/loss estimates, build/protocol and match identifiers.
3. **Build temporal features:** evaluate patterns across multiple actions and multiple matches, rather than one isolated event.
4. **Correlate independent evidence:** combine deterministic rule violations with repeated behavioral evidence and, where available, trusted anti-cheat reports.
5. **Assign confidence and disposition:** separate telemetry, suspicion, confirmed exploit and adjudicated sanction. A detection score is not automatically a ban.
6. **Review and preserve evidence:** retain enough redacted context for an authorized reviewer to understand the decision and for an appeal to be evaluated.

Candidate server-derived signals include:
- Repeated requests that violate the same server-enforced state transition or action-rate rule.
- Repeated movement outside a validated, game-mode-specific movement envelope after accounting for server corrections and network quality.
- Shot requests inconsistent with server weapon state, cadence, ammo or accepted shot sequence.
- Repeated hit claims that cannot be reconciled with server-side traces/collision results.
- Repeated unauthorized inventory, equipment, objective or role transitions.
- Coordinated patterns across sessions that are independently corroborated by server records.

Signals that must not independently trigger a permanent/global ban:
- High kill/death ratio, win rate, headshot ratio or score.
- High accuracy or unusual but legal reaction time.
- A single lag spike, packet burst, disconnect, clock anomaly or server correction.
- A single player report, mass report or community-server accusation.
- A single anti-cheat alert without context and policy review.
- Device model, platform, accessibility input, controller type or network provider by itself.

Network conditions are a first-class confounder. Store server-observed latency/jitter/loss and correction context with relevant events; use bounded tolerances and compare like-for-like conditions. Do not silently relax core authority checks because a client claims high ping. Where the server cannot safely determine whether a request is valid, reject that action or defer adjudication rather than trusting the client.

### D. Client integrity and commercial anti-cheat: platform boundary

Client anti-cheat is supplementary. It may increase the cost of tampering on a supported PC client, but it cannot make a client trustworthy and cannot replace server validation.

Current official Epic documentation reviewed for EOS Anti-Cheat states:
- EOS Anti-Cheat requires EOS SDK 1.15 or later; the Windows bootstrapper requirement includes `start_protected_game.exe` from EOS SDK 1.16 or later, and the documented client interface requires a 64-bit operating system.
- The current integration checklist explicitly says Anti-Cheat does not support Android or iOS. It also excludes Linux ARM64 for the client interface.
- Epic's crossplay overview describes Easy Anti-Cheat support for Windows, macOS, ChromeOS and Linux 64-bit; this does not establish Android/iOS support.
- EOS Trust & Safety services can be used with EOS Connect identities and do not inherently require players to have an Epic Games account. This is separate from platform coverage of the Anti-Cheat client.

Consequences for Plague-Strike Zombie:
- EAC is a candidate defense-in-depth layer for supported PC clients, subject to a real UE 5.8 + Linux x86_64 Dedicated Server integration prototype and current vendor terms.
- EAC cannot be the universal client-integrity requirement for the Android/iOS crossplay population.
- The server must enforce identical gameplay authority rules regardless of client platform or whether a supported client anti-cheat module is active.
- Do not block mobile players merely because the PC-only protection is unavailable to them; instead apply platform-appropriate integrity and server-side controls consistently.
- Do not select a kernel-level or other invasive client component without a documented threat model, privacy review, platform compatibility test, user disclosure and support/appeal plan.
- Steam VAC/Game Bans are separate Steamworks mechanisms. Valve's public Game Ban infrastructure can expose a ban on a Steam profile; this has reputational and account-level consequences and must not be treated as a casual automated response to weak behavioral suspicion.

No EAC/VAC product has been selected or integrated in this repository. No vendor contract, paid tier, kernel-driver deployment, mobile integrity provider or platform certification has been verified.

### E. Evidence, privacy, retention and auditability

Proposed evidence record (design only):
- event_id, schema_version, server_id, match_id, round_id, canonical account_id and provider identity reference;
- server build, protocol/release identity and anti-cheat policy version;
- server timestamp and monotonic sequence;
- event category, rule identifier, observed values and permitted bounds;
- authoritative state snapshot/delta needed to reproduce the decision;
- latency/jitter/loss/correction context where relevant;
- evidence provenance (server simulation, backend admission, third-party signal, player report);
- detector/rule version, confidence, disposition and reviewer decision;
- integrity metadata for tamper-evident storage and audit trail.

Privacy and data minimization:
- Do not log passwords, access/refresh tokens, Steam tickets, EOS credentials, raw payment data or arbitrary client memory.
- Avoid collecting full process lists, unrelated files, keystrokes, microphone/camera data or persistent device identifiers unless a separately reviewed, disclosed and necessary vendor feature requires them.
- Restrict evidence access by role; log reviewer access and every sanction change.
- Define retention periods by evidence category and legal purpose; delete or anonymize expired telemetry, while preserving only the minimum records required for a live appeal, legal obligation or security investigation.
- Keep player reports separate from verified server evidence. Reports are leads, not verdicts.
- Provide an in-game explanation and a review/appeal route for sanctions, consistent with the applicable platform rules.

The evidence pipeline should be append-only or otherwise tamper-evident for security decisions. A reviewer must be able to see which rule fired, what server facts supported it, which detector version ran and why a particular sanction was chosen.

### F. Sanction policy and false-positive safeguards

Use graduated, reversible responses:
- **Telemetry only:** record a low-confidence anomaly; no player-facing penalty.
- **Protective action:** reject the invalid action, rate-limit a request or end a corrupted session without declaring the account a cheater.
- **Review queue:** preserve evidence for authorized review; no automatic global ban.
- **Temporary restriction:** only where the evidence and policy threshold justify it; define duration and appeal path.
- **Confirmed global sanction:** reserved for the PSZ developer after corroborated evidence and review. It affects access to PSZ official services according to the published policy.
- **Community-server sanction:** controlled by that community server's authorized owner/staff and applies only to that server. It must not silently become a PSZ global sanction.

Separate the detection engine from the sanction authority. Automated systems may generate evidence and recommend a disposition; they must not grant themselves global-ban authority. Emergency automated containment should be narrow, reversible, time-bounded and auditable.

Before a permanent sanction, require:
- reproducible server-side evidence or multiple independent corroborating signals;
- review for known legitimate explanations (movement mechanics, latency, collision bugs, weapon tuning, server defects and build mismatch);
- a reason code and policy version;
- reviewer identity and timestamp;
- player-facing explanation that does not disclose sensitive detection internals;
- appeal intake, independent review where practical, and a reversal/correction process.

Never use a community ban as proof of a global violation. Never automatically propagate a third-party anti-cheat flag into a permanent PSZ-wide ban without validating its provenance, scope, confidence and appeal status.

### G. Security test matrix for the future UE 5.8 game

| Test group | Required cases | Expected outcome |
|---|---|---|
| Movement | Invalid acceleration/speed/state transition; legitimate bhop, air-strafe, long-jump, knockback, slope and correction cases | Impossible state rejected; intended mechanics and valid corrections accepted |
| Fire control | Wrong weapon, empty magazine, reload, cooldown, burst, stale sequence and excessive RPC rate | Server rejects invalid requests; ammo and cadence remain server-owned |
| Hit/damage | Forged client hit/damage, blocked line of sight, range, penetration and target-state mismatch | Only server simulation can create damage |
| Inventory | Unowned item, invalid slot, duplicate purchase/grant, out-of-phase use | No unauthorized state mutation; operations idempotent |
| Infection/objectives | Wrong team/role, wrong phase, out-of-range interaction, replayed completion | Server rejects invalid transition |
| Network impairment | High latency, jitter, packet loss, reordering, reconnect and server correction | No client authority escalation; no false sanction from network noise alone |
| Telemetry | Missing, duplicate, delayed and malformed events; clock skew; schema mismatch | Detection fails safely, marks evidence quality, does not fabricate certainty |
| False positives | Legitimate high-skill players, accessibility inputs, platform differences, unusual but legal movement | No permanent sanction from a single statistical outlier |
| Evidence | Redaction, access control, integrity, retention expiry, appeal and reviewer audit | Evidence is minimal, attributable, protected and reviewable |
| Sanctions | Duplicate events, concurrent review, expired temporary sanction, appeal reversal, community/global scope | Idempotent, reversible where applicable, scope enforced |
| Platform parity | Windows, Android, iOS clients against Linux Dedicated Server, with/without PC anti-cheat | Same server-side gameplay rules; unsupported client AC is not treated as proof of cheating |

### H. Repository-specific implementation status

The current repository remains a backend-only Node.js/PostgreSQL service. The previous source audit found service-to-service HMAC authentication, trusted proxy handling, API rate limits, server-bound admission grant design, replay protection and dedicated-server heartbeat token controls. These protect backend/service boundaries; they are not a gameplay anti-cheat implementation.

No UE game source, gameplay RPC implementation, movement validator, weapon/hit validator, server-derived behavioral telemetry, evidence store, report review UI, sanction service, appeal workflow or EAC/VAC integration exists in the inspected repository. The current server registry and admission components are also not fully wired into a live matchmaker/allocator/UE Dedicated Server.

This section is therefore research/design only. No anti-cheat runtime code, migration, vendor configuration, client binary, server binary or live enforcement test has been created.

### I. Recommended implementation order

1. Build the first playable authoritative UE 5.8 Dedicated Server prototype without a commercial anti-cheat dependency.
2. Implement and test server-owned movement, fire, hit/damage, inventory, infection and round state.
3. Add structured, privacy-minimized server event logging and deterministic security reason codes.
4. Build replayable test scenarios and measure false-positive behavior under real latency/loss conditions.
5. Add a reviewable evidence pipeline, report handling, sanction scope and appeals before enabling permanent bans.
6. Prototype EAC only on supported PC platforms; separately validate Linux x86_64 Dedicated Server topology and current SDK requirements.
7. Keep Android/iOS gameplay protected by the same authoritative server rules; evaluate platform-native integrity signals only when a concrete threat model justifies them.
8. Enable graduated enforcement only after telemetry quality, reviewer operations, retention policy and appeal process are tested.

### Official references reviewed

- Epic — Anti-Cheat Integration Checklist (current platform exclusions and SDK prerequisites): https://dev.epicgames.com/docs/epic-online-services/trust-and-safety/anti-cheat-interfaces/anti-cheat-integration-check-list
- Epic — Using the Anti-Cheat Interfaces (client/server integration model and platform exclusions): https://dev.epicgames.com/docs/epic-online-services/trust-and-safety/anti-cheat-interfaces/using-anti-cheat
- Epic — Anti-Cheat Interfaces (EOS Trust & Safety integration overview): https://dev.epicgames.com/docs/epic-online-services/trust-and-safety/anti-cheat-interfaces/anti-cheat-interfaces
- Epic — Crossplay Introduction (platform coverage notes for EOS services and Easy Anti-Cheat): https://dev.epicgames.com/docs/epic-online-services/accounts-and-social/crossplay/crossplay-introduction
- Epic — EOS Overview (EOS Game Services, Connect identities, Easy Anti-Cheat, Reports and Sanctions): https://dev.epicgames.com/docs/epic-online-services/eos-overview
- Valve — Anti-cheat and Game Bans (server-authoritative state, player messaging and Game Ban policy): https://partner.steamgames.com/doc/features/anticheat
- Valve — Anti-cheat Integration (Steam Game Ban API behavior and secure-server enforcement): https://partner.steamgames.com/doc/features/anticheat/vac_integration
- Epic — Setting Up Dedicated Servers in Unreal Engine (client-server authority model; UE 5.9 page used only for the general authority concept, not as UE 5.8 setup instructions): https://dev.epicgames.com/documentation/unreal-engine/setting-up-dedicated-servers-in-unreal-engine
- Epic — UE 5.8 Networking API reference: https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/Networking?application_version=5.8

Section status: research/design only. No game-side anti-cheat implementation or live test has been performed.

## 23. Player reports, moderation workflow, sanctions, appeals and scope isolation

### A. Policy invariants

1. A report is an allegation and investigative lead, not proof and not an automatic ban trigger.
2. Community-server owners and authorized staff may moderate only their own registered community server. Local bans, mutes and kicks cannot affect official matchmaking, other community servers, global PSZ inventory or global account access.
3. Only the PSZ developer's authorized moderation authority may issue, change or revoke a global PSZ sanction.
4. Permission to investigate a report does not automatically grant permission to sanction the reported player.
5. Players must receive a clear reason and usable appeal path for PSZ-issued sanctions, subject to narrowly defined abuse-prevention limits.
6. Every moderation action must be attributable, scoped, time-bounded where applicable and auditable.
7. Report volume, community accusation or third-party signal is never sufficient by itself for a permanent global sanction.

### B. Report intake and triage

Proposed in-game report categories:
- Cheating / exploit abuse.
- Harassment, threats or targeted abuse.
- Voice/text abuse, if those communication features are present.
- Griefing / intentional team sabotage.
- Inappropriate player name, profile or user-generated content.
- Other rule violation.

A report should identify the authenticated reporter account, target account resolved from trusted match/server context, match/round/server reference, category, bounded optional description, and relevant server-side event references where available. Client locale/platform/build may be retained for support context, not as proof.

The game should make reporting available from the scoreboard/player interaction and post-match screen. Reporting should not require leaving the match. The backend validates the reporter session, match membership or permitted post-match window, target participation, category, payload bounds and rate limits.

Do not accept arbitrary executables, archives, memory dumps or unrelated personal data. Do not automatically capture voice, microphone recordings, desktop contents or full client process lists when a report is submitted. Voice moderation, if ever added, requires a separate feature and privacy/legal review.

Proposed triage states:
- RECEIVED — accepted and assigned a report ID.
- DUPLICATE_LINKED — correlated with an existing case without discarding the new reporter's context.
- QUEUED — waiting for review or evidence enrichment.
- UNDER_REVIEW — assigned to an authorized reviewer.
- NEEDS_MORE_EVIDENCE — insufficient reliable evidence to decide.
- ACTION_TAKEN — a scoped moderation action was issued.
- NO_VIOLATION — reviewed and not substantiated.
- CLOSED_DUPLICATE — duplicate linked to a canonical case.
- REJECTED_INVALID — malformed, out of scope or demonstrably abusive submission.

Reports may be correlated with server-side rule violations, match records and previous substantiated cases. Correlation helps prioritize review; report count must not become a vote or automatic sanction score. Protect against coordinated mass-report attacks and report flooding with per-account, per-match and risk-based limits. A rate limit must not eliminate a bounded route for urgent safety reports.

The reporter receives a minimal status update without access to another player's private evidence or confidential sanction details. The target is not shown the reporter's identity. Community staff see only reports and evidence scoped to their own server.

### C. Case review and evidence quality

A moderation case separates original player statements, report metadata, authoritative server records, anti-cheat/vendor signals, moderator notes, final finding, reason code and any appeal.

Evidence provenance must be explicit. A player report, screenshot, clip, server event, automated detector result and third-party anti-cheat signal are different evidence types and must not be represented as interchangeable facts.

Review checklist:
1. Confirm target account and match/server scope.
2. Confirm the event belongs to the target and relevant build/protocol.
3. Check server records and network/latency context.
4. Consider bugs, collision issues, desynchronization, accessibility input and legitimate mechanics.
5. Distinguish intentional misconduct from accidental play, unclear rules or a game defect.
6. Record the rule and supporting evidence, including contrary evidence or uncertainty.
7. Choose the narrowest proportionate action.
8. Record reviewer identity, timestamp and policy version.

For serious or permanent global sanctions, require corroborated evidence and a second authorized reviewer where staffing permits. A reviewer personally involved in a case should not be its sole final decision-maker. Emergency temporary containment for an immediate credible threat must be narrow, time-limited, documented and promptly reviewed.

Do not expose raw anti-cheat detection internals or other players' private information in player-facing reasons. Provide enough information for the sanctioned player to understand the general rule and contest mistaken identity, context or evidence.

### D. Permission model and moderation control planes

Keep the two moderation control planes separate.

**Community-server scope**
- Community Owner: manage staff and issue local moderation actions for that server.
- Community Manager: review local reports and issue approved local warnings/time-limited restrictions.
- Community Moderator: review reports and issue local kick, mute or temporary ban within configured limits.
- Read-only Auditor: inspect permitted local moderation history without issuing actions.

Every community action includes community_server_id. The backend verifies current membership, permission, server ownership/claim status and action scope on every request. A community moderator cannot query global PSZ cases merely by changing a server ID in a request.

**Global PSZ scope**
- Global Support Reviewer: triage player support and appeals; no unilateral permanent-ban authority.
- Global Moderator: review evidence and issue policy-approved temporary global sanctions within granted limits.
- Senior Trust & Safety Reviewer: approve serious/permanent sanctions, revocations and appeal reversals.
- Security Administrator: manage system configuration and access; administrative access does not automatically grant case merits authority.
- Auditor: read-only access to audit records and decisions.

Use deny-by-default and least privilege. Re-check authorization on every API operation, including case reads, evidence access, exports, assignments, sanction creation, changes and appeal decisions. Privileged actions require step-up authentication and protection against self-approval and cross-tenant access.

### E. Sanction taxonomy and enforcement

| Scope | Action | Example consequence |
|---|---|---|
| Community server only | Warning | Recorded warning on that server |
| Community server only | Kick | Remove from current community server |
| Community server only | Mute | Disable communication on that server |
| Community server only | Temporary ban | Deny access to that one community server until expiry |
| Global PSZ | Communication restriction | Disable defined PSZ communication features |
| Global PSZ | Matchmaking restriction | Deny entry to official matchmaking |
| Global PSZ | Official-service restriction | Deny access to specified official online services |
| Global PSZ | Temporary global ban | Deny specified PSZ services until expiry |
| Global PSZ | Permanent global ban | Deny specified PSZ services after high-confidence review and appeal path |

Sanctions must be capability-based rather than a single ambiguous banned flag. Each sanction needs a unique ID, canonical account ID, scope, optional community_server_id, action code, affected capabilities, policy/rule code, player-facing reason, issue/effective/expiry times (or explicit permanent marker), issuer and approver identities, source case, status, appeal eligibility/reference and immutable audit events.

Enforcement points:
- Community server: validate its own local sanction before join or relevant actions.
- Official matchmaking: check active global sanctions before queue entry, assignment and reservation issuance.
- Dedicated Server: independently check trusted admission context and current global restriction state before spawn/admission, using a defined short-lived cache/fail-closed policy for new admissions.
- Communication: enforce communication-specific restrictions in the relevant service; a gameplay ban does not automatically mute voice/text.
- Define active-match behavior explicitly. New sanctions may block future admission immediately; removal from an active match must be governed by the action code and policy, not an accidental generic account flag.

Do not use IP/device fingerprint bans as the default. They are prone to shared-network/device false positives and privacy concerns. Canonical account identity is the primary scope; exceptional linked-account/evasion policy requires separate evidence and privacy review.

Do not automatically submit a Steam public Game Ban for every PSZ global sanction. Valve's Game Ban mechanism can make the ban publicly visible on a Steam profile and is not a universal Android/iOS enforcement system. Defer integration until evidentiary threshold, public consequences, platform rules and appeals are reviewed.

### F. Appeals and independent review

Every PSZ global sanction should expose a sanction reference ID, general rule/policy category, issue date and expiry/permanent status, affected services/features, appeal eligibility and support reference.

Proposed appeal flow:
1. Player authenticates to the canonical PSZ account and selects an eligible sanction.
2. Backend verifies that the sanction belongs to that account, is appealable and has not exceeded the permitted appeal limit.
3. Player selects a reason (wrong account/identity, mistaken interpretation, missing context, technical/network issue, new evidence, other) and submits a bounded explanation.
4. Backend creates an appeal linked to the exact sanction and source case; duplicate submissions are idempotently handled.
5. Appeal is assigned to a reviewer who did not make the original final decision where practical.
6. Reviewer checks original evidence, policy version, enforcement scope and new evidence.
7. Decision is recorded as UPHELD, REDUCED, REVOKED or NEEDS_MORE_INFORMATION, with reason and timestamp.
8. If reduced/revoked, enforcement is updated transactionally and dependent caches/services are notified; player is informed.
9. Appeal and original sanction remain in audit history; the original decision is not erased.

An appeal does not automatically suspend a sanction. If the sanction is materially uncertain, evidence source defective or systemic false-positive incident suspected, an authorized reviewer may pause enforcement while investigating. Players must not be forced to disclose unrelated personal data to appeal.

For community-server sanctions, the initial appeal goes to that server's owner/manager under its published local rules. PSZ may provide a separate escalation route for abuse of community-server powers or violation of PSZ platform rules, but escalation does not automatically convert a local ban into a global sanction.

### G. Data model and API proposal

Proposed tables/entities (not implemented):
- player_reports — immutable report submission and reporter/target/match references.
- moderation_cases — canonical case, status, assignment, priority and scope.
- moderation_case_reports — links duplicate/related reports to a case.
- moderation_evidence_refs — typed, provenance-bearing references to server events or approved attachments.
- moderation_case_notes — access-controlled reviewer notes with author and timestamp.
- moderation_actions — warnings, kicks, mutes and case dispositions.
- account_sanctions — global PSZ sanctions and capability restrictions.
- community_server_sanctions — isolated server-local sanctions.
- sanction_appeals — appeal record per permitted appeal attempt/policy.
- moderation_assignments — reviewer assignment and conflict-of-interest metadata.
- moderation_audit_events — append-only actor/action/object/scope/reason history.
- moderation_rate_limits — report, appeal and privileged-action quotas.

Proposed route families (design only):
- POST /v1/reports — authenticated report submission.
- GET /v1/reports/{report_id} — reporter's limited status view.
- GET /v1/moderation/cases — authorized queue.
- GET /v1/moderation/cases/{case_id} — scoped case/evidence view.
- POST /v1/moderation/cases/{case_id}/assign — reviewer assignment.
- POST /v1/moderation/cases/{case_id}/decision — case disposition.
- POST /v1/moderation/sanctions — privileged global sanction issuance.
- POST /v1/moderation/sanctions/{sanction_id}/revoke — privileged revocation.
- POST /v1/sanctions/{sanction_id}/appeals — player appeal.
- GET /v1/sanctions/me — authenticated player's own active/recent sanctions.
- Separate /v1/community-servers/{server_id}/... routes for local actions, always scoped to verified server membership.

Every route uses canonical account identity from authenticated session or trusted server context; never accept arbitrary account ID, moderator role, server ID or evidence URL as authority from the caller.

### H. Privacy, retention and abuse controls

- Bound report text length and submission frequency; validate Unicode/control characters and reject executable content.
- Store minimum report metadata needed for review; do not expose reporter identity to the target or ordinary community moderators.
- Keep evidence in controlled storage with short-lived access grants; never place private evidence URLs in public responses or ordinary logs.
- Define documented retention periods and legal-hold process before launch.
- Restrict sensitive case access and log every view/export/download.
- Rate-limit repeated reports and appeals without treating unsubstantiated reports as misconduct by default.
- Sanction proven report abuse only after review.
- Provide localized reason codes; free-form moderator text must not be the only reason.
- Support data access/deletion obligations without indiscriminately deleting security records that must lawfully be retained; document retention basis and pseudonymize where possible.

### I. External service assessment: EOS and Steam

Epic documents EOS Reports and Sanctions as separate Trust & Safety services. EOS Sanctions stores sanction records, but the game developer implements their consequences. EOS provides active-sanction retrieval and appeals; Sessions integration can enforce configured matchmaking restrictions. EOS Reports accepts player behavior reports. The UE 5.8 API reference exposes IOnlinePlayerSanctionEOS methods for querying sanctions and creating appeals.

Implications:
- EOS Reports/Sanctions are viable integration candidates because EOS is already a planned project integration and the UE 5.8 API surface is documented.
- They are not automatically the PSZ moderation control plane: PSZ still needs canonical account mapping, community-local scope, roles, evidence workflow, reviewer permissions, appeals UI and audit policy.
- Do not keep two independent conflicting sanction authorities. If EOS Sanctions is adopted, define one PSZ canonical decision record and an idempotent provider projection keyed by the appropriate EOS identity. Provider failure must not silently clear a PSZ global sanction.
- Steam Community Moderation is about Steam Community content moderation; it is not a general in-game report/case/appeal backend for a cross-platform title.
- Steam Game Bans are a separate public Steam-profile mechanism and remain deferred pending policy and false-positive review.

No EOS Reports/Sanctions configuration, API credentials, UE 5.8 runtime integration or Steam Game Ban integration is present or tested in the inspected backend repository. No vendor/service is selected as the final system of record.

### J. Repository-specific status

The current repository tree contains authentication, account identity linking, session management, admission and dedicated-server registry components/migrations. The inspected API router exposes health, Steam authentication, session management, CSRF and account-linking routes. The migration set inspected through 014_dedicated_server_registry.sql contains no player reports, moderation cases, global sanctions, community-server sanctions, appeals, reviewer assignments or moderation audit tables.

No report submission route, moderation dashboard, local community ban API, global sanction check in matchmaking/admission, appeal route or moderation service exists in the current backend. Earlier sections describe policy and proposed community roles, but these designs are not runtime implementation.

This section is research/design only. No migration, route, service, dashboard, sanction, report or appeal has been created or tested.

### K. Security and acceptance test matrix

| Test | Expected result |
|---|---|
| Report player not in referenced match | Reject or require verifiable permitted post-match context |
| Spoof target account/server/match ID | Resolve from trusted context; reject mismatch |
| Mass-report same target | Rate-limit/correlate; never auto-ban by report count |
| Malformed/oversized report | Reject safely; no uncontrolled attachment |
| Community moderator reads another server's case | Deny; no cross-server IDOR |
| Community moderator attempts global sanction | Deny regardless of client-supplied role/scope |
| Revoked moderator reuses old session/role | Re-check current permissions and deny |
| Reviewer attempts self-approval | Require independent approval for defined high-impact actions |
| Duplicate sanction request/retry | Idempotent; no duplicate active sanction |
| Sanction expiry/revocation | Enforcement updates consistently at all admission points |
| Appeal for another account's sanction | Deny without revealing sanction existence/details |
| Duplicate appeal submission | Idempotent or policy-limited; no duplicate case spam |
| Appeal reverses sanction | Revoke enforcement and propagate update; preserve audit history |
| EOS/provider outage | Do not silently clear canonical PSZ sanctions or grant unauthorized access |
| Community ban submitted as global evidence | Treat only as a lead; require independent PSZ review |
| Audit record access/export | Role-checked, logged, redacted and scoped |
| Retention expiry/legal hold | Apply documented policy without uncontrolled indefinite retention |

### L. Implementation sequence

1. Publish player rules, sanction categories, scope boundaries, reason codes, retention and appeal policy.
2. Implement PSZ canonical report/case/sanction/appeal data model and service tests.
3. Add authenticated report submission and reporter status UI.
4. Add reviewer queue, scoped evidence view, assignments and append-only audit.
5. Add community-server local moderation only after ownership claims and RBAC are live.
6. Add global sanction issuance/revocation with dual control for high-impact sanctions.
7. Integrate global sanction checks into official matchmaking and Dedicated Server admission.
8. Add player-facing sanction status and appeals, including reviewer separation and reversal propagation.
9. Prototype EOS Reports/Sanctions adapter only after PSZ data model and identity mapping are stable.
10. Run abuse, IDOR, false-positive, outage, retention and appeal tests before enabling permanent sanctions.

### Official references reviewed

- Epic — EOS Overview (Reports and Sanctions are EOS Trust & Safety services; Connect identities): https://dev.epicgames.com/docs/epic-online-services/eos-overview
- Epic — Sanction Players: Introduction (Sanctions stores records; game implements consequences; temporary/permanent sanctions and appeals): https://dev.epicgames.com/docs/epic-online-services/trust-and-safety/sanctions-interface/sanctions-guide/sanctions-intro
- Epic — Retrieve Sanctions (active sanctions, reference IDs and enforcement/appeal use): https://dev.epicgames.com/docs/epic-online-services/trust-and-safety/sanctions-interface/sanctions-guide/retrieve-sanctions
- Epic — Reports Interface API Reference: https://dev.epicgames.com/docs/api-ref/interfaces/reports
- Epic — Enforce Sanctions in Sessions: https://dev.epicgames.com/docs/epic-online-services/multiplayer/lobbies-and-sessions/sessions-interface/enforce-sanctions
- Epic — UE 5.8 IOnlinePlayerSanctionEOS API (active sanction query and appeal function): https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineSubsystemEOS/IOnlinePlayerSanctionEOS
- Valve — Steam Community Moderation (reported content triage, resolving reports, warnings and bans): https://partner.steamgames.com/doc/marketing/community_moderation
- Valve — Anti-cheat and Game Bans (public Steam profile visibility and player-facing notice expectations): https://partner.steamgames.com/doc/features/anticheat
- OWASP — Authorization Cheat Sheet (deny by default, per-request authorization and logging): https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html
- OWASP — Logging Cheat Sheet (security event logging and data minimization): https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet

Section status: research/design only. No moderation runtime implementation or live provider test has been performed.

## 24. Account security, provider linking, compromise recovery and administrator protection

### A. Canonical account security principles

PSZ owns the canonical player account (account_id). Steam, EOS, Google and Apple are external identity providers, not independent PSZ progression accounts. A verified provider subject maps to one canonical PSZ account. Email address, display name, platform nickname, client-supplied account ID, device ID and an unverified profile field are not proof of account ownership.

Security invariants:
1. A provider identity already linked to an account must never be silently reassigned to another account.
2. Linking a provider requires a recently authenticated PSZ session and fresh proof from the provider being linked.
3. Switching platforms must resolve the existing canonical PSZ account; it must not create a second account merely because the player is on another device.
4. Account merge is a separate high-risk operation, not a side effect of login or provider linking.
5. Losing one provider credential must not automatically transfer the account to a newly supplied email, phone number or device.
6. Recovery must use previously established independent evidence, not only contact information added during a suspected compromise.
7. Recovery, provider changes and other high-risk events invalidate affected sessions and outstanding recovery/link challenges and notify established contact channels.
8. Support employees and community-server administrators must never ask players for passwords, Steam tickets, OAuth access/refresh tokens, recovery codes or session tokens.

### B. Existing backend implementation verified

**Steam authentication**
- The public Steam auth handler accepts only a bounded platformProof request body and rejects pre-existing Cookie/Authorization credentials on the login endpoint.
- Steam identity is verified by the configured provider verifier; the Steam auth service validates the returned SteamID format and atomically finds or creates a canonical PSZ account.
- Browser-origin requests receive an HttpOnly, Secure, __Host- session cookie; native requests without Origin receive a Bearer token in the response.
- Steam login has a shared rate-limit dependency and fails closed if that limiter is unavailable.
- Browser requests are constrained by exact HTTPS origins and cross-site request checks.

**PSZ sessions**
- Session tokens are 256-bit random opaque values with the pszs_ prefix.
- PostgreSQL stores SHA-256 token digests rather than raw session tokens.
- Sessions have idle and absolute expiry.
- Rotation retires the old token and inserts a replacement transactionally.
- Reuse of a consumed/rotated token causes the associated session to be revoked.
- Session routes support extend, rotate and revoke for the authenticated current session.
- Browser cookie sessions use Secure, HttpOnly, __Host- cookies and SameSite configuration.
- Session and account-link handlers require CSRF verification for cookie transport and apply rate-limit dependencies.
- The router exposes a CSRF bootstrap route for authenticated cookie sessions.

**Platform identity linking**
- Account-link challenges are generated with a random UUID and high-entropy random token; only the SHA-256 challenge-token digest is stored.
- Challenge lifetime is configurable but constrained to 60–600 seconds; default is 300 seconds.
- The challenge is bound to canonical account ID, authenticated session binding, provider and expiry.
- Completion verifies the platform proof server-side and consumes the challenge atomically.
- Database constraints enforce one provider subject globally and at most one identity per provider for a given canonical account.
- Successful link operations produce an account identity audit event.
- The account-link HTTP handler derives account ID from the authenticated server-side session, not request JSON, and checks CSRF for cookie transport.

These are source-inspection findings, not a claim that a live production deployment or provider integration has been tested.

### C. Current gaps and limitations

The inspected repository does not currently contain:
- account recovery request/challenge/approval routes or recovery tables;
- MFA enrollment, verification, reset or recovery-code management;
- passkey/WebAuthn registration or authentication;
- a user-facing list/revoke-all-sessions endpoint;
- a service operation to revoke every active session for an account;
- an account security activity page or notification delivery pipeline;
- a provider unlink route/service and corresponding unlink audit event;
- a secure provider replacement workflow;
- an account-merge service, merge review or rollback process;
- a compromised-account lock/recovery state machine;
- administrator MFA/step-up authentication or privileged-action approval workflow.

The identity schema permits steam and eos, but runtime enables only providers with a concrete verifier; inspected composition has Steam configured and no EOS verifier. Google and Apple are not currently represented as supported providers in the backend provider type/schema. EOS Connect is planned, not an active recovery provider.

The current account-link store records successful links but not a full provider unlink lifecycle. The existing current-session revoke operation is not equivalent to revoke-all-sessions. Do not advertise these missing features as available.

### D. Provider login and linking policy

**Steam**
- In-game Steam session tickets must be verified by the PSZ backend using Valve's documented server-side flow; never trust a SteamID sent by the client.
- Browser Steam OpenID is a separate web authentication flow. Do not treat a browser OpenID assertion as an in-game session ticket or vice versa.
- Keep Valve Publisher Web API credentials on the backend only.
- Re-authenticate the currently signed-in PSZ account before linking a different Steam identity.

**EOS Connect**
- EOS Connect uses provider credentials to resolve a Product User ID (PUID) and supports linking external identities to an existing PUID through its Connect link flow.
- EOS PUID is an EOS service identity, not a replacement for PSZ's canonical account ID.
- If adopted, store the PUID as an additional provider identity mapped to the canonical PSZ account; keep PSZ account/progression ownership authoritative.
- EOS Connect has its own LinkAccount and UnlinkAccount APIs. PSZ must keep its own mapping, audit and recovery semantics consistent with EOS operations.
- Do not enable Epic Account Services as a mandatory login requirement merely to obtain EOS Connect Game Services unless that product decision is explicitly changed.

**Google and Apple mobile identities**
- Treat Google and Apple as separate future provider adapters, each with its own platform-native authorization and server-side token verification.
- Use authorization-code/PKCE or the provider's recommended native SDK flow where applicable; do not accept an unverified email address or profile payload as proof.
- Keep client secrets and provider refresh tokens out of the game client, logs and repository. Store provider credentials only when needed, encrypted at rest with restricted access and revocation support.
- Do not assume a Steam PC session ticket is available to an Android/iOS client.
- Cross-platform login resolves to the same PSZ canonical account only after a previously linked provider identity or explicit secure link flow proves ownership.

**Linking flow**
1. Player signs into an existing PSZ account using an already linked provider.
2. For a sensitive link operation, require recent authentication or step-up verification.
3. Player explicitly selects the provider to link and sees which PSZ account will receive it.
4. Backend creates a short-lived, single-use, session-bound challenge.
5. Client obtains fresh provider proof using the exact provider flow and sends it to PSZ.
6. Backend validates signature/issuer/audience/nonce/expiry and provider-specific subject; no client-supplied subject is trusted.
7. In a transaction, verify challenge binding, provider-subject uniqueness and account-provider uniqueness; consume the challenge and append the audit event.
8. Notify existing verified contact channels that a new identity was linked.
9. Rotate the current session and offer the user a security-activity view.

If the provider subject is already linked to another PSZ account, reject the operation and direct the user to account recovery/support. Never silently merge accounts or move the identity.

### E. Unlinking and provider replacement

Unlinking is security-sensitive because it may remove the player's only usable login method.

Proposed rules:
- Require recent authentication with a different still-linked provider or a high-assurance recovery method.
- Never permit unlinking the last recoverable authentication method unless the player first establishes and verifies a replacement.
- Explain which devices/platforms may lose login access before confirmation.
- Require step-up verification and CSRF protection for browser cookie sessions.
- Apply a cooling-off period or notification/alert for high-risk provider replacement; define the exact delay after usability and abuse testing rather than inventing a fixed value now.
- Notify all previously verified channels; provide a route to report an unauthorized change.
- Revoke sessions associated with the removed credential or, for suspected compromise, all account sessions.
- Record provider, provider subject, actor, time, reason and outcome in an append-only identity audit trail. Never put raw tokens or provider proofs in audit records.
- Prevent provider identity reuse conflicts and race conditions with database constraints and a transaction.
- If EOS is used, coordinate PSZ mapping updates with EOS_Connect_UnlinkAccount and reconcile partial failures. Provider unlink must not delete the canonical PSZ account or progression.

### F. Account recovery and compromised-account process

Do not build recovery around security questions, a user-provided screenshot of a profile, a display name, an email address alone, IP address, device fingerprint or a support agent's subjective confidence.

Candidate recovery methods, in descending preference:
1. Authenticate with another provider already linked to the same canonical PSZ account.
2. Use a previously issued single-use recovery code, stored by the player offline; store only a secure verifier/hash server-side.
3. Use a previously verified recovery contact or independent authenticator, with risk-based additional proof.
4. Manual support review only as a documented exception, requiring multiple independent account-history signals and a second reviewer for account transfer/provider replacement.

Recovery code requirements:
- Cryptographically secure random generation with at least 64 bits of entropy; prefer a sufficiently long human-readable code set.
- Display once at enrollment and allow replacement only after strong reauthentication.
- Store only a keyed/one-way verifier, never plaintext.
- Single use, atomic consumption, brute-force protection and notification on use.
- Never ask the user to email or post a recovery code to support.

Proposed compromised-account workflow:
1. Player reports loss/compromise through a public support route that does not reveal whether an account exists.
2. Apply bounded protective controls to recovery attempts; do not lock an account solely because an attacker submitted a report.
3. Verify ownership using a previously linked provider or pre-established recovery evidence.
4. If credible compromise is established, temporarily suspend the affected authenticator(s), revoke all active sessions and invalidate outstanding login/link/recovery challenges.
5. Review recent provider links/unlinks, session rotations, recovery changes, purchases/entitlements and other security events.
6. Remove unauthorized provider links only after ownership is re-established and the player confirms the corrected identity set.
7. Re-bind a secure login method, issue new recovery codes and require reauthentication.
8. Notify established contact channels and provide an appeal/escalation route if a legitimate player is mistakenly restricted.
9. Preserve a minimal security audit trail under a documented retention policy.

Recovery must not automatically restore an old email/phone/recovery address that was superseded during the compromise. Newly added contact details must not become the sole proof for reversing a recent security change.

### G. Sessions, devices and high-risk actions

Add a security page showing active sessions with session ID (non-secret), created/last-used time, platform/client type and app build where reliably known, approximate region only if derived lawfully and accurately, current-session marker and revoke action.

Do not display raw IP addresses by default or claim exact physical location from IP. Do not collect invasive device fingerprints. Device labels should be user-editable or coarse and must not be treated as authentication proof.

Add:
- revoke this session;
- revoke all other sessions;
- revoke all sessions (including current) and require fresh login;
- account-wide security event notifications;
- current-session rotation after provider link/unlink, recovery or MFA changes;
- short-lived reauthentication/step-up grants bound to one operation, account, session, action and expiry.

Require step-up for provider link/unlink/replacement, recovery method changes, MFA/passkey reset, account merge, sensitive privacy/security changes, purchases or entitlement transfers if those are later added, and administrator role/credential changes.

If a rotated token is reused, the existing store revokes that session. Future account-wide compromise response should revoke all account sessions, not just the token presented. Avoid automatic global account lockout based only on IP change or an untrusted client risk score.

### H. MFA, passkeys and administrator security

**Player accounts**
- Offer passkeys/WebAuthn as a future strong authentication option where platform support and UX permit.
- Offer TOTP as an additional option if passkeys are not available; SMS should not be the primary high-assurance factor.
- Issue single-use recovery codes when MFA is enabled.
- MFA reset must be at least as strong as MFA enrollment/recovery; support staff must not bypass it informally.
- Re-authenticate for sensitive account operations and after suspicious session/recovery events.

**Web administration and staff**
- Require MFA for every privileged PSZ staff and community control-panel account; prefer passkeys/WebAuthn, with TOTP as a fallback.
- Separate account support, moderation, security administration and production infrastructure permissions.
- Require step-up and, for high-impact operations, two-person approval for account identity transfer, global sanctions, recovery override, credential rotation and production secrets.
- Deny by default and validate permissions on every request.
- Log privileged reads, exports, role changes, recovery actions and security-setting changes; redact secrets.
- Do not rely on a hidden URL, Steam nickname, IP allowlist or shared password as administrator authentication.

### I. Proposed data model and APIs

Proposed entities (not implemented):
- account_authenticators — provider/factor binding metadata, state, created/verified/revoked timestamps.
- account_recovery_codes — one-way verifiers, issued/consumed/revoked timestamps.
- account_recovery_cases — recovery state, evidence references, reviewer and decision.
- account_recovery_events — append-only recovery audit.
- account_security_events — provider links/unlinks, session events, MFA changes, suspicious activity and notifications.
- account_session_devices — non-secret session metadata for the security page.
- account_step_up_grants — one-operation, short-lived authorization grants.
- account_provider_link_events — link/unlink/replacement audit with conflict outcomes.
- admin_authenticators and admin_privileged_action_approvals — staff MFA and dual-control records, if staff identity is separated from player identity.

Proposed route families (design only):
- GET /v1/account/security — own linked providers, authenticators and security summary.
- GET /v1/account/sessions — own active session metadata.
- POST /v1/account/sessions/revoke-others — revoke other sessions.
- POST /v1/account/sessions/revoke-all — revoke all sessions.
- POST /v1/account/providers/{provider}/unlink — secure provider unlink.
- POST /v1/account/recovery-codes/rotate — rotate recovery codes after step-up.
- POST /v1/account/recovery/start and /complete — recovery challenge flow.
- POST /v1/account/step-up — issue operation-bound step-up grant.
- POST /v1/account/compromise/report — public, privacy-preserving compromise intake.
- Separate staff routes for recovery review and privileged approvals.

All routes must resolve account identity from the authenticated session or verified provider proof. Do not accept account_id, provider subject, session ID or staff role as caller-controlled authority.

### J. Privacy and notification boundaries

- Store the minimum provider data needed to authenticate and map the account.
- Keep provider access/refresh tokens encrypted and isolated if retained; otherwise discard them after verification.
- Never log session tokens, OAuth codes, provider tickets, recovery codes, authorization headers, client secrets or full identity tokens.
- Notify through established verified channels after provider link/unlink, recovery, session revocation, MFA/passkey changes and suspected compromise.
- Notifications should include time, action and a safe support path, but no secret or one-click destructive action without fresh authentication.
- Use short-lived signed notification/action links only when necessary and bind them to the intended account/action.
- Define retention for security events and recovery evidence; keep evidence access role-scoped and audited.
- Do not use IP/device fingerprint as a definitive identity or sole account-recovery signal.

### K. Repository-specific security test matrix

| Test | Expected result |
|---|---|
| Client submits arbitrary account ID during provider link | Ignore/reject; use authenticated session account |
| Provider proof is expired, forged, wrong audience or wrong nonce | Reject |
| Link challenge replayed or expired | Reject atomically |
| Same provider identity linked concurrently to two accounts | Exactly one succeeds; other receives safe conflict |
| Attempt to link provider already used by same account | Reject/idempotent only under explicitly defined policy |
| Link attempt without recent authentication/step-up | Reject for sensitive linking policy |
| Browser link request without valid CSRF | Reject |
| Unlink last recovery method | Reject until replacement method is verified |
| Provider unlink API fails after PSZ update | Reconcile safely; do not leave silent inconsistent mappings |
| Reuse a rotated session token | Revoke associated session and emit security event |
| Revoke all sessions while requests race | No old active session survives except a newly authenticated recovery session |
| Recovery code guessed/replayed | Rate-limit; code is single-use and stored only as verifier |
| Recovery requested for unknown account | Generic response; no account enumeration |
| Recently changed recovery email used to reverse compromise | Require independent previously established proof |
| Support agent attempts MFA/recovery bypass | Deny; require documented privileged approval |
| Admin without MFA attempts privileged route | Deny |
| Session/security page queried for another account | Deny; no IDOR |
| Logs or error telemetry contain secrets | Test fails; redact before persistence |
| Provider revocation notification received | Invalidate relevant provider session and require safe reauthentication |

### L. Implementation order and decision gates

1. Keep existing Steam auth, hashed opaque sessions, rotation/reuse detection, CSRF and short-lived account-link challenge protections.
2. Add account-wide session listing and revoke-all/revoke-others, with race-safe store operations and notifications.
3. Add append-only provider link/unlink events and safe unlink/replacement workflow; do not enable unlink until last-login protection is tested.
4. Implement account security activity and notification delivery.
5. Choose recovery assurance based on NIST guidance and project risk; issue single-use recovery codes and establish a documented support exception process.
6. Add player MFA/passkeys and secure MFA recovery.
7. Add privileged staff MFA, role separation, step-up and dual approval for high-impact actions.
8. Add Google/Apple provider adapters only after platform-specific native flows, server verification, token storage/revocation and store policy are validated.
9. Add EOS Connect verifier and PUID mapping only after UE 5.8 provider prototype and account-link lifecycle tests; keep PSZ canonical account authoritative.
10. Run race, replay, account enumeration, CSRF, IDOR, provider outage, recovery abuse, session hijack and notification tests before enabling production recovery.

### Official references reviewed

- NIST SP 800-63B-4 — Account Recovery and Authenticator Events (recovery codes, independent authenticators, notifications and prompt suspension/invalidation of compromised authenticators): https://pages.nist.gov/800-63-4/sp800-63b.html
- NIST SP 800-63B-4 — Authenticator Event Management: https://pages.nist.gov/800-63-4/sp800-63b/events/
- OWASP — Forgot Password Cheat Sheet (non-enumerating responses, rate limits, secure tokens, compromised-account recovery, session invalidation and notifications): https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html
- OWASP — Session Management Cheat Sheet (reauthentication after risk events): https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html
- OWASP — Multifactor Authentication Cheat Sheet (recovery methods and reset safeguards): https://cheatsheetseries.owasp.org/cheatsheets/Multifactor_Authentication_Cheat_Sheet.html
- Valve — User Authentication and Ownership (Steam session tickets, backend verification and browser OpenID are distinct flows): https://partner.steamgames.com/doc/features/auth
- Epic — EOS Connect Interface API Reference (Connect login, link and unlink APIs): https://dev.epicgames.com/docs/api-ref/interfaces/connect
- Epic — EOS Connect Link Account (link external credentials to an existing Product User): https://dev.epicgames.com/docs/api-ref/functions/eos-connect-link-account
- Epic — Identity Provider Management (provider token verification and external account mapping): https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/identity-provider-management
- Epic — Player Search / Unlink a Player's Account (unlinking removes that provider's ability to sign in until re-linked; does not remove the EOS player): https://dev.epicgames.com/docs/epic-online-services/player-and-game-data/player-search
- Google — OAuth 2.0 Best Practices (secure client credentials/tokens and native platform storage): https://developers.google.com/identity/protocols/oauth2/resources/best-practices
- Google — Account Linking with OAuth (authorization-code flow and explicit link/unlink UX): https://developers.google.com/identity/account-linking/oauth-linking
- Apple — TN3194: Handling account deletions and revoking tokens for Sign in with Apple: https://developer.apple.com/documentation/technotes/tn3194-handling-account-deletions-and-revoking-tokens-for-sign-in-with-apple
- Apple — Sign in with Apple Token Revocation API: https://developer.apple.com/documentation/signinwithapplerestapi/revoke-tokens

Section status: research/design only. No account-recovery, MFA, passkey, unlink, revoke-all or security-notification runtime feature has been implemented or live-tested.


---

## Section 25 — Player Privacy, Personal Data Inventory, Retention & Deletion

### 25.1 Scope and status

This section audits the current backend source and defines a privacy-by-design target for Plague-Strike Zombie (PSZ) across Windows/Steam, Android, iOS, PSZ web services, community servers and official Dedicated Servers.

This is an engineering and product-policy assessment, not a legal opinion or a completed GDPR compliance certification. The final controller/processor roles, lawful bases, international transfer mechanisms, age-related obligations and retention periods require jurisdiction-specific legal review before launch.

Status labels:
- **Observed** — verified in the current GitHub `main` source or migrations.
- **Proposed** — target design only; not implemented.
- **Unverified** — requires deployment, vendor, platform or legal confirmation.

### 25.2 Actual backend source inspection

Observed in current `main`:
- `src/api-http-application.ts` routes health/readiness, Steam authentication, session operations, CSRF bootstrap and account identity linking. It does not expose a user privacy dashboard, data export, consent-preference, privacy-request or account-deletion workflow.
- `src/server-config.ts` requires a PostgreSQL connection, explicit HTTPS origins, trusted proxy configuration and server-side secrets for Steam authentication, session binding, CSRF and rate limiting.
- `src/steam-ticket-verifier.ts` validates a bounded hexadecimal Steam ticket and sends it to Valve's fixed AuthenticateUserTicket endpoint using a server-side Publisher API key. The verifier does not establish a need to retain the raw ticket after verification.
- `src/postgres-session-store.ts` persists opaque session token hashes and session lifecycle timestamps; it does not need the raw session token in the database.
- `migrations/009_account_sessions.sql` stores account ID, token hash, creation/expiry/absolute-expiry and revocation timestamps.
- `migrations/011_canonical_accounts.sql` creates canonical PSZ account rows and restrictive foreign keys for identity/session-related data.
- The repository tree contains no dedicated privacy-request, export-job, consent-preference, retention-policy or deletion-worker module.

This does not prove that infrastructure providers, reverse proxies, hosting platforms, Steam, EOS, mobile stores or future analytics SDKs collect no additional data. Those systems require a separate vendor and deployment inventory.

### 25.3 Governing privacy principles

Design requirements:
1. Specify a concrete purpose before adding a data field or telemetry event.
2. Collect only fields necessary for that purpose; prefer aggregate or pseudonymous data when identity is not needed.
3. Define a lawful basis and provide transparent notice before processing begins.
4. Keep data only as long as the documented purpose or a legal obligation requires.
5. Restrict access by role and need-to-know; encrypt data in transit and at rest where appropriate.
6. Make correction, access, export, objection/consent withdrawal where applicable, and deletion requests operationally actionable.
7. Keep records of privacy requests and processing decisions without retaining unnecessary copies of the data being deleted.
8. Apply the same review to SDKs, crash reporting, analytics, community servers, support tools, backups and subprocessors.

GDPR Article 5 establishes purpose limitation, data minimisation, accuracy, storage limitation, integrity/confidentiality and accountability. Articles 6, 12–22, 25, 28, 30, 32 and 35 may also be relevant depending on the actual processing and risk. Do not assume consent is the lawful basis for every operation; select and document a lawful basis per purpose.

### 25.4 Proposed PSZ data inventory

The table below is a design proposal, not a claim that every field is currently collected.

| Data class | Minimum proposed fields | Purpose | Default handling |
|---|---|---|---|
| Canonical account | PSZ account ID, created-at, account state | Account continuity and service delivery | Retain while account exists; deletion workflow handles it |
| Platform identity | Provider name, provider subject ID, verification state, linked-at | Authenticate and link Steam/EOS/Google/Apple | Store provider identifiers only; never store provider passwords |
| Session security | Session ID, token hash, issued/expiry/revocation times | Authentication and incident response | Never log raw token; expire and purge according to policy |
| Match records | Match ID, server ID, pseudonymous account IDs, mode, result, timestamps | Matchmaking, progression, disputes and integrity | Define separate retention by record type and purpose |
| Gameplay anti-cheat telemetry | Server-derived event type, bounded measurements, build/protocol, match ID | Detect and investigate gameplay manipulation | Minimise; avoid collecting unrelated device or personal content |
| Reports/moderation | Report category, target account ID, match/server reference, decision, reviewer ID | Safety and enforcement | Restricted access; evidence-specific retention schedule |
| Network/security events | Timestamp, event code, request correlation ID, outcome, pseudonymous account/session reference | Detect abuse and troubleshoot | Redact credentials; minimise IP and user-agent retention |
| Support requests | User-submitted text and attachments, ticket ID, status | Resolve support cases | Warn users not to submit secrets; controlled attachment retention |
| Commerce (future) | Provider transaction IDs, SKU, amount/currency, entitlement event | Purchases, refunds and entitlement audit | Do not store card data; provider-specific legal/accounting retention |
| Preferences | Locale, accessibility and privacy choices | User-selected experience | Keep only active settings and required audit history |
| Diagnostics (optional) | Crash type, app/build version, platform, minimal stack/context | Diagnose crashes | Optional collection where required; strip tokens, paths and identifiers where feasible |

Avoid collecting by default:
- Real-world legal name, home address, phone number or date of birth unless a specific feature or law makes a field necessary.
- Contacts, photos, precise GPS location, microphone, camera, clipboard or unrelated device files.
- Keystrokes, unrelated process lists, full device contents or browsing history.
- Passwords, raw authentication tickets, OAuth access/refresh tokens, session bearer tokens, private keys or publisher API keys in logs.
- Voice chat recordings or chat transcripts as a general anti-cheat measure.
- Persistent hardware fingerprints or cross-app tracking identifiers without a separately justified, reviewed purpose and platform-policy basis.
- Full packet captures or full IP history as a default long-term player profile.

### 25.5 IP addresses, device data and network metadata

An IP address can be personal data when it relates to an identifiable person. Treat full IP addresses and stable device identifiers as restricted data even where the user is represented internally by a pseudonymous PSZ account ID.

Proposed controls:
- Use the source IP only for immediate network routing, abuse prevention, rate limiting, regional routing where justified, and narrowly scoped security investigation.
- Do not expose full player IP addresses in community server browser results, ordinary moderation screens, public APIs or player-facing match history.
- Community server operators may see connection information needed to operate their own server, subject to their own applicable legal obligations and published notice. PSZ should not silently centralise their full connection logs.
- If a central security system needs correlation, consider a keyed, rotating pseudonymous representation rather than a permanent plain IP field. A keyed hash is still potentially personal data and must not be described as anonymous.
- Set a short, documented default retention for raw IP security logs; extend only for a specific documented incident/legal hold with access logging and expiry.
- Do not infer precise location from IP and present it as fact. Region selection should use coarse region data and should not require GPS permission.
- Avoid storing complete User-Agent strings where a small platform/client-version classification is sufficient.

Exact IP retention duration is **not yet selected**. It must be decided after abuse-response, provider-log, jurisdiction and operational requirements are documented. Do not invent a universal GDPR retention number.

### 25.6 Logging, crash reporting and anti-cheat evidence

Use structured, bounded security events with event ID, timestamp, event category, result, service, correlation ID and pseudonymous subject reference where necessary.

Redaction rules:
- Never log passwords, Steam tickets, OAuth tokens, session tokens, CSRF values, API keys, database URLs, private keys or full authorization headers.
- Do not include full request bodies by default.
- Sanitize player-supplied strings to prevent log injection and cap field lengths.
- Restrict raw diagnostic access; use separate permissions for support, security, moderation and infrastructure.
- Keep audit logs tamper-evident and monitor access; audit-log readers and exports too.
- Separate operational logs, security evidence, moderation records and product analytics. They have different purposes and retention needs.
- Crash dumps can contain memory, file paths, account identifiers and credentials. Treat them as sensitive, restrict access, redact where possible and define deletion/expiry.
- Anti-cheat evidence must be server-derived where possible, match-scoped, minimal and reviewable. A client report or client telemetry is untrusted input, not proof.
- No continuous microphone/camera capture, keylogging, unrelated process scanning or arbitrary file inspection as a default anti-cheat mechanism.

### 25.7 Retention schedule — policy must be explicit before launch

Do not set one blanket retention duration for every database table. Create a versioned retention register with:
- Data category and exact fields.
- Purpose and lawful basis.
- System of record and all replicas/subprocessors.
- Retention trigger (creation, last activity, account deletion, case closure, transaction date).
- Normal retention period and maximum exception.
- Deletion/anonymisation job and verification method.
- Legal hold criteria, approving role and expiry/review date.
- Backup expiry and restore reconciliation behavior.

Proposed lifecycle categories:
- Active account data: while needed to provide the account/service, then process deletion or a documented exception.
- Session tokens and expired security state: revoke promptly; purge expired rows/tokens through maintenance after the operational investigation window is defined.
- Raw network/security logs: short operational window, with narrowly scoped incident hold.
- Match history and progression: retain only while required for player-facing service, competitive integrity, fraud prevention or a documented legal purpose; define separate fields and durations.
- Reports and sanction evidence: case-based retention, review/appeal window plus a justified integrity period; delete or de-identify when no longer needed.
- Support attachments: delete after case closure and defined support/appeal window unless a legal hold applies.
- Analytics: prefer aggregate/de-identified datasets; set source-event expiry and prohibit re-identification for unrelated purposes.
- Purchase/tax/accounting records: retain only the legally required transaction subset for the applicable jurisdiction; deletion of a game account does not automatically erase records that must lawfully be retained.
- Backups: fixed rotation and expiry; deletion requests must not silently reintroduce deleted data after restore.

These are categories, not approved numeric durations. Legal and operational owners must approve the actual schedule before production.

### 25.8 Player privacy controls and request workflow

Proposed account privacy area:
- Show the categories of data PSZ processes and their purposes.
- Show linked identity providers and account security state without exposing provider secrets.
- Let a player request an export of accessible account data.
- Let a player correct supported profile/preferences data.
- Let a player request account deletion from inside the mobile app and from an external web page.
- Provide privacy contact and request status.
- Explain which records may remain temporarily for legal, security, fraud, dispute or accounting reasons, with category-specific reasons and expiry.
- Distinguish account deletion from unlinking a provider, uninstalling an app, revoking a platform token, and deleting a local client cache.

Export design:
1. Reauthenticate the requester using an appropriate recent authentication event.
2. Create a bounded asynchronous export job.
3. Include only data relating to that canonical account and authorised data categories.
4. Exclude secrets, other players' personal data, internal security secrets and third-party confidential data.
5. Provide a short-lived, single-use download link or authenticated download.
6. Log the request and completion without logging the export payload.
7. Expire and delete the generated archive automatically.

Deletion design:
1. Reauthenticate and show consequences before confirmation.
2. Create an idempotent deletion request and state record.
3. Revoke sessions and pending identity-link challenges; block new sign-in/transactions as appropriate.
4. Revoke provider tokens where the integration and provider API support it; unlinking a provider is not the same as deleting its provider-side account.
5. Delete or anonymise data across primary DB, object storage, search/index stores, analytics, support systems and processors according to the approved schedule.
6. Preserve only narrowly justified legal/security/accounting records, separated and access-restricted.
7. Mark backups for expiry; ensure restore procedures replay deletion tombstones or otherwise reconcile deleted accounts before restored data is exposed.
8. Notify the user when the request is complete or explain a lawful delay/exception.
9. Keep a minimal deletion audit record that does not recreate the deleted profile.

### 25.9 Platform and storefront gates

Apple App Store:
- Guideline 5.1.1 requires a privacy policy link in App Store Connect metadata and within the app, describing collection, use, third-party sharing, retention/deletion and consent withdrawal.
- Apps that support account creation must provide account deletion within the app, subject to the guideline's stated exceptions.
- Permission prompts must be purpose-specific; do not request contacts, photos, location, microphone or other protected resources unless a feature actually needs them.
- App Privacy disclosures must match actual app and third-party SDK behavior, not only the backend's intended design.

Google Play:
- If an app enables account creation, Google Play requires an in-app account deletion path and an external web resource through which users can request deletion.
- Data Safety disclosures must match actual collection, sharing, security and deletion behavior, including SDKs and processors.
- Apply the current User Data policy and account-deletion requirements at submission time; policy exceptions and regional rules must be checked against the then-current documentation.

GDPR:
- Identify controller(s), processor(s), lawful basis per purpose, privacy notice, data-subject rights process, processor agreements, international transfer safeguards and breach response.
- Determine whether a DPIA is required for the actual processing, especially if systematic monitoring, large-scale profiling or other high-risk processing is introduced.
- Do not claim GDPR compliance based only on having a privacy policy or deletion email address.

### 25.10 Third-party processors and community servers

Create a vendor register before launch:
- Hosting/cloud and database providers.
- CDN, DDoS protection, DNS, email and support tools.
- Steam, Epic Online Services and platform identity services.
- Apple/Google distribution and purchase services.
- Crash reporting, analytics, anti-cheat and moderation vendors.
- Community server operators where PSZ supplies software, directory or central services.

For each vendor record:
- Exact data fields disclosed and purpose.
- Controller/processor role and contract/DPA status.
- Hosting/processing regions and international transfers.
- Retention, deletion and subprocessor terms.
- Security controls, breach notification and access controls.
- Whether data is optional, required or user-triggered.
- How user rights requests are routed and fulfilled.

Community server operators are independent operators of their own servers; do not assume PSZ can delete every copy they collect. PSZ's notice must explain the distinction between PSZ-operated services and independently operated community servers, and provide a contact route for the relevant operator where appropriate.

### 25.11 Proposed backend architecture (not implemented)

Potential tables/services, subject to schema review:
- `privacy_request` — request ID, canonical account ID, request type, status, timestamps, requester verification state.
- `privacy_request_events` — append-only state transitions, actor, reason code and minimal metadata.
- `privacy_preferences` — versioned, purpose-specific optional choices; do not use one generic consent boolean.
- `retention_policies` — versioned data category, trigger, duration, exception and owner.
- `deletion_tombstones` — pseudonymous account reference and deletion completion state for backup/restore reconciliation.
- `processor_registry` — vendor, purpose, data categories, region, contract and review date.
- `export_jobs` — bounded asynchronous job state, archive reference, expiry and requester account.

Candidate API routes (not present today):
- `GET /v1/account/privacy/summary`
- `POST /v1/account/privacy/export-requests`
- `GET /v1/account/privacy/export-requests/{id}`
- `POST /v1/account/privacy/deletion-requests`
- `GET /v1/account/privacy/deletion-requests/{id}`
- `GET /v1/account/privacy/preferences`
- `PATCH /v1/account/privacy/preferences`

All routes require canonical-account authorization, reauthentication for sensitive operations, CSRF protections for cookie sessions, rate limits, idempotency where appropriate, strict output minimisation and audit events. No endpoint should expose another account's data through caller-supplied IDs.

### 25.12 Acceptance and abuse test matrix

- Export request cannot enumerate accounts or retrieve another account's data.
- Export URL expires, is single-use or appropriately authenticated, and is never written to logs.
- Concurrent duplicate deletion requests converge to one idempotent workflow.
- Deleted account cannot create a new session through a stale identity-link challenge.
- Provider unlink/revoke failure is recorded and retried without falsely reporting completion.
- Data is deleted/anonymised across every registered store and processor, or an explicit exception is surfaced.
- Backup restore cannot resurrect a deleted account without applying deletion tombstones.
- Legal hold requires an authorised reason, scope, reviewer and expiry; it does not silently preserve unrelated data.
- Retention job failures alert and retry safely; expired data is not kept indefinitely because a worker silently stopped.
- Logs, crash reports and telemetry contain no raw Steam tickets, access tokens, session tokens, passwords or secrets.
- IP address access is restricted, audited and excluded from public/community directory responses.
- Community-server data and PSZ central account data have clear ownership and request-routing boundaries.
- App Store privacy labels, Google Play Data Safety form, privacy policy and SDK behavior are reconciled against a production build before submission.

### 25.13 Implementation order and release blockers

1. Build and approve a field-level data inventory and vendor/processor register.
2. Decide lawful basis, controller/processor roles, notices and age-related scope with qualified counsel.
3. Approve numeric retention schedules per data category and legal-hold rules.
4. Implement structured redacted logging and secret scanning before adding more telemetry.
5. Add privacy request state machine, export and deletion workflow; test backup restore reconciliation.
6. Add player-facing privacy controls and in-app deletion for mobile.
7. Audit every SDK and third-party processor against actual platform disclosures.
8. Conduct DPIA/legal review if the actual processing triggers it.
9. Complete Apple App Privacy, Google Play Data Safety and GDPR readiness review against release candidate binaries and deployed services.

**Current status:** source audit and design only. No privacy dashboard, export endpoint, consent manager, retention worker, deletion worker, processor register, DPIA, production data inventory or compliance certification has been implemented or completed.

### Official references reviewed

- GDPR Regulation (EU) 2016/679, especially Articles 5, 6, 12–22, 25, 28, 30, 32 and 35: https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng/
- European Commission — GDPR principles, data minimisation and storage limitation: https://commission.europa.eu/law/law-topic/data-protection/data-protection-explained/principles-gdpr_en
- European Commission — Data protection by design and by default: https://commission.europa.eu/law/law-topic/data-protection/data-protection-explained/obligations_en
- Apple — App Store Review Guidelines, 5.1 Privacy: https://developer.apple.com/app-store/review/guidelines/
- Google Play — Account deletion requirements: https://support.google.com/googleplay/android-developer/answer/13327111
- OWASP — Logging Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html

Section status: research/design only; no runtime feature or compliance claim.


---

## Section 26 — Infrastructure Security, DDoS Resilience, Secrets, Database Protection & Disaster Recovery

### 26.1 Scope and status

This section reviews the current backend repository and defines a target infrastructure-security model for PSZ's web/API control plane, PostgreSQL, official Linux Dedicated Servers, community servers, CI/CD and hosting-provider boundary.

It does not select a hosting vendor, certify DDoS capacity, establish production availability, or claim a production deployment exists.

Status labels:
- **Observed** — confirmed in repository source/configuration/docs.
- **Proposed** — target design only.
- **Unverified** — requires production configuration, provider confirmation, load testing or incident exercise.

### 26.2 Current repository inspection — confirmed state

Observed:
- Backend is a Node.js HTTP API with PostgreSQL. `src/server.ts` creates a PostgreSQL pool, verifies database connectivity before listening, creates the runtime and closes the HTTP server/pool on SIGINT/SIGTERM.
- `src/node-api-server.ts` uses Node's HTTP server; its documentation explicitly says TLS terminates at the hosting layer. It bounds request body size (default 64 KiB, configurable only within 1 KiB–1 MiB), header size (16 KiB), validates request target and derives client identity through an injected trusted-proxy resolver.
- `src/trusted-proxy-client-key.ts` trusts forwarding headers only when the direct TCP peer matches an exact configured proxy IP. It walks the X-Forwarded-For chain from right to left, rejects malformed/overlong chains and supports at most 16 entries. CIDR ranges are intentionally unsupported.
- `src/server-config.ts` requires explicit database URL/SSL choice, exact HTTPS public/allowed origins, trusted proxy addresses, Steam Publisher API key/AppID, session/CSRF/rate-limit secrets and a bounded PostgreSQL pool size. Secret fields have a minimum byte/character length check; this is not a secret vault or rotation system.
- `src/postgres-steam-auth-rate-limiter.ts` applies a shared PostgreSQL fixed-window limiter to unauthenticated Steam login, default 20 requests per client per 60 seconds, with a keyed hash of the trusted client key.
- `src/postgres-session-rate-limiter.ts` applies account/client limits to session extend/rotate/revoke. Other rate-limit modules exist for account linking and service requests.
- `src/postgres-service-request-nonce-store.ts` and service request authentication provide nonce replay protection for authenticated service-to-service requests.
- `.github/workflows/ci.yml` grants `contents: read`, runs typecheck/build/tests and a disposable PostgreSQL 16 backup/restore test. It does not deploy the game or backend.
- The CI workflow references `actions/checkout@v7` and `actions/setup-node@v7` by mutable major-version tags, not immutable full commit SHAs.
- `scripts/backup-postgres.sh` creates a custom-format logical dump, uses restrictive umask, a temporary file/lock, validates the archive listing and writes a SHA-256 checksum. It does not encrypt, upload, schedule, retain off-host copies or archive WAL.
- `docs/architecture/025-postgres-backup-and-restore.md` explicitly says this is not a complete disaster-recovery system and requires off-host encrypted storage, a retention policy, RPO/RTO decisions and periodic isolated restore drills.
- No production database, deployed reverse proxy, firewall policy, DDoS service, monitoring/on-call integration, secret manager, production backup destination, WAL archive, standby database, production incident exercise or live dedicated-server fleet is configured in this repository.

### 26.3 Threat model and trust boundaries

Protect these assets:
1. Canonical PSZ accounts and platform identity links.
2. Session signing/binding secrets, CSRF secrets, Steam Publisher API key and future provider credentials.
3. PostgreSQL account, match, reservation, sanctions, commerce and moderation data.
4. Reservation/admission grants, server registry credentials and heartbeat identities.
5. Game-server process integrity, match availability and player traffic.
6. Build artifacts, signing/provenance metadata and deployment credentials.
7. Backup archives, WAL archives and recovery keys.

Trust zones:
- Public Internet / clients — untrusted.
- Edge DDoS/WAF/reverse proxy — trusted only when origin access is restricted to the verified edge and proxy identity chain is configured correctly.
- PSZ API — public control plane, separately protected from game UDP.
- PostgreSQL — private data plane, never publicly reachable.
- Official Dedicated Server — trusted only after cryptographic enrollment and per-server authorization; a process or IP address alone is not proof.
- Community Dedicated Server — independently operated and not trusted with PSZ global credentials.
- CI runner/build system — temporary privileged environment; must not receive production secrets for untrusted pull requests.
- Hosting provider control plane — external administrative trust boundary; provider credentials must be narrowly scoped.

Compromise of a community server must not expose the PSZ database, global signing keys, Steam Publisher key, other servers' credentials or global moderation controls.

### 26.4 DDoS and network protection

Separate the two traffic planes:
- **Control plane:** HTTPS API, account login, reservation, server registration, web administration.
- **Gameplay plane:** UE dedicated-server UDP traffic and any explicitly selected relay/transport.

Do not assume a web CDN/WAF automatically protects arbitrary game UDP. Select a network mitigation service that explicitly supports the chosen UDP protocol, destination ports, packet rates, origin concealment and actual hosting topology.

Proposed layers:
1. Upstream/provider network DDoS mitigation before traffic reaches the origin.
2. Network firewall/security groups with default-deny inbound rules.
3. Public HTTPS API behind a supported L7 reverse proxy/WAF, with origin restricted to that proxy.
4. Application-level request limits, concurrency bounds, body/header/timeouts and cheap validation before expensive work.
5. Separate database network, no public database port.
6. Per-match/per-server capacity limits and admission authorization on the game server.
7. Monitoring for packet rate, bandwidth, connection count, CPU, memory, socket pressure, DB pool saturation and queue depth.
8. Runbooks for attack declaration, provider escalation, traffic scrubbing, temporary feature degradation and recovery.

For game UDP, evaluate a provider that can proxy or scrub UDP while preserving the game's transport semantics and required client identity/latency. Test with real UE Dedicated Server traffic, not only synthetic HTTP traffic.

Cloudflare Spectrum documentation describes L3/L4 protection for TCP/UDP applications and origin-IP concealment, but custom TCP/UDP applications require an Enterprise plan and paid add-on according to its current product documentation. Magic Transit is a different network-prefix product with its own prerequisites and pricing. These are research candidates, not a PSZ selection or assumed affordable solution. A web-only Cloudflare proxy is not evidence that UE game UDP is protected.

Origin protection is mandatory if a proxy/scrubbing provider is used:
- Restrict origin ingress to the provider's documented source ranges or private tunnel.
- Replace/rotate exposed origin addresses after migration where possible.
- Reject direct-origin traffic.
- Trust forwarded client identity only from the exact proxy chain.
- Keep management/admin endpoints private or separately authenticated.
- Revalidate provider IP ranges and firewall rules as part of operational change control.

### 26.5 API and resource-exhaustion controls

Current code already has body/header bounds, explicit proxy identity, and selected rate limits. Production target should extend protection to every expensive or abuse-sensitive route:
- Independent limits by trusted client IP, canonical account, session, provider identity, endpoint and global service budget where applicable.
- Use token-bucket or sliding-window controls for burst tolerance; review current fixed-window boundaries for burst behavior.
- Separate authentication attempts from per-account abuse controls to avoid an attacker locking a victim out by exhausting a single account-only quota.
- Bound concurrent requests, database pool waiters, outbound Valve/provider calls, request timeouts and response sizes.
- Apply circuit breakers and bounded retries to external dependencies; never retry unboundedly.
- Reject malformed/oversized input before cryptographic, database or third-party work where possible.
- Make expensive actions asynchronous and quota-controlled.
- Protect health/readiness endpoints from becoming an information leak or expensive DB probe.
- Use generic public errors; detailed diagnostics stay in restricted logs.
- Keep graceful degradation: if analytics, community directory or nonessential dashboard functions fail, do not take down active gameplay or core authentication.
- Fail closed for new official admissions when reservation, sanction or identity authority cannot be verified; do not convert to player-hosted/P2P fallback.

OWASP's DoS guidance recommends inventorying resource exhaustion and single points of failure, applying cheap validation first, rate limits, timeouts, resource caps and graceful degradation. Rate limiting must be tuned from real traffic baselines rather than copied blindly.

### 26.6 Firewall and service exposure policy

Proposed baseline:
- PostgreSQL listens only on private network interfaces; security group allows only backend/API and approved backup/maintenance paths.
- Backend API exposes HTTPS through the selected edge; direct origin ingress is denied.
- Official DS exposes only the exact game transport ports required by the selected UE/relay topology, plus explicitly required Steam query/game-server ports if used.
- DS management/heartbeat/control traffic uses outbound authenticated HTTPS where possible; no public SSH, RCON or arbitrary management port for community administration.
- SSH/administrative access is private, key-based, MFA-protected and audited; no shared administrator account.
- Metrics, traces, database admin tools and provider consoles are not public.
- Egress is restricted where operationally feasible; service processes should not have unrestricted access to cloud metadata, arbitrary internal networks or arbitrary external destinations.
- Separate production, staging and development credentials, networks, databases and cloud projects/accounts where feasible.
- Community server owner credentials are scoped to one community server; no cloud provider API key is distributed to game servers.

Exact port lists cannot be finalized until UE transport, Steam Game Server API, EOS session topology and hosting provider are selected and tested.

### 26.7 Secret and key management

Classify secrets:
- High impact: database superuser/owner credentials, cloud account credentials, deployment credentials, global signing keys, Steam Publisher Web API key.
- Service secrets: HMAC service authentication keys, heartbeat tokens, per-server private keys, session binding pepper, CSRF secret, rate-limit peppers.
- Public identifiers: Steam AppID, EOS Product/Sandbox/Deployment IDs and public certificates where designed to be public. These are not substitutes for secrets.

Requirements:
- Store production secrets in a dedicated secret manager or provider-native secret store; do not store them in Git, client binaries, game config files, container images, logs, issue trackers or screenshots.
- Use workload identity/OIDC for CI-to-cloud authentication where supported instead of long-lived cloud keys.
- Scope secrets to one service, environment and purpose; no shared master credential across backend, DS and community servers.
- Prefer asymmetric per-server credentials so one server compromise does not expose a fleet-wide shared secret.
- Keep private keys non-exportable where supported; otherwise encrypt at rest and restrict operator access.
- Rotate credentials with overlap windows and explicit revocation; record key ID, creation, owner, scope, rotation and revocation metadata, never the secret itself.
- Maintain an emergency rotation runbook for Steam Publisher key, database credentials, service HMAC keys, session/CSRF secrets, provider API keys and DS credentials.
- Rotation of session binding/CSRF secrets must account for active sessions and fail-safe invalidation behavior.
- Never put production secrets in pull_request workflows or fork-originated code execution.
- Review access quarterly and after role changes/incidents.

### 26.8 PostgreSQL hardening

Production target:
- Private networking and TLS with certificate verification; current config supports SSL and rejects unauthorized certificates when enabled, but deployment must set and verify it.
- Dedicated least-privilege runtime role, separate migration role and separate backup role.
- Runtime role should not be superuser, database owner or able to create roles/extensions unless strictly required.
- Restrict database privileges per schema/table and use parameterized queries (current code uses parameterized SQL in inspected paths).
- Require strong unique credentials and rotate them; prefer managed identity/certificate authentication if provider supports it.
- Encrypt storage and backups; protect encryption keys separately from backup objects.
- Enable provider/database audit logging for privileged operations and connection failures, with redaction and retention controls.
- Monitor connection count, slow queries, locks, replication/WAL lag, storage growth, backup age, restore failures and privilege changes.
- Keep PostgreSQL patched on a supported major release; test major upgrades in staging.
- Use connection pool limits and query timeouts; do not let an API flood exhaust DB connections.
- Separate read-only analytics/reporting access from write-capable application roles.
- Restrict production data access to named operators with MFA, approval and audit trail.

### 26.9 Backup, restore, RPO and RTO

Observed backup implementation is a useful logical-dump foundation and CI restore smoke test, not production disaster recovery.

Proposed production strategy:
- Encrypted off-host backups in a separate account/failure domain from the primary database.
- Immutable/object-lock or version-protected retention where the selected provider supports it.
- Continuous WAL archiving/PITR if the approved RPO requires recovery closer than the scheduled logical dump interval.
- Periodic base backup plus verified continuous WAL chain; monitor archive lag and missing segments.
- Backup cluster-global roles, grants, extension requirements, schema migration history and operational configuration separately.
- Keep encryption key recovery procedures independent of the primary account.
- Test restoration into an isolated environment, run migrations/application consistency checks, validate account/identity/session/admission relations, and record duration.
- Conduct a documented failover/cutover drill before launch and on a defined cadence.
- A backup is not considered recoverable until a restore has succeeded and application-level checks have passed.

RPO and RTO are product/business decisions, not values to invent:
- RPO = maximum acceptable data loss measured in time.
- RTO = maximum acceptable time to restore service.
- Set different targets for account/identity/commerce data, match telemetry, community directory snapshots and ephemeral server heartbeats.
- If a target is not met by the chosen backup method, change the method or explicitly accept the risk.

PostgreSQL documents SQL dumps, file-system backups and continuous archiving/PITR as distinct methods. A logical `pg_dump` alone cannot replay WAL and provide PITR.

### 26.10 Availability and failure isolation

Required behavior:
- Active match simulation remains on the DS even if PSZ web panel, analytics, community directory or nonessential API features fail.
- New official match admission fails closed if identity, sanction, reservation or server allocation authority is unavailable.
- An active match must not switch to P2P/listen-server when backend or relay fails.
- A community server continues its own simulation during PSZ panel/control-plane outage; management actions queue or fail safely.
- Database outage triggers bounded API failure, not infinite retry or unbounded queue growth.
- Provider allocator outage prevents new match allocation; it does not corrupt existing match records or reassign an active match to an untrusted endpoint.
- A failed region should be removed from new matchmaking; existing matches follow a documented drain/continue/terminate policy.
- DNS, certificate expiry, edge proxy, secrets manager, email/support, Steam/EOS and cloud control plane are separate dependencies with their own outage behavior.
- Avoid a single global Redis/cache/queue dependency unless its failure mode is explicitly handled; no cache is authorization authority for a security-critical decision.

### 26.11 CI/CD and supply-chain controls

Observed CI uses read-only repository contents permission and no production deploy step, but actions are referenced by major tags.

Proposed controls:
- Pin every third-party and GitHub Action to a verified full commit SHA; use Dependabot/Renovate or a controlled update process to maintain versions.
- Set minimal per-job permissions; only grant write/deploy permissions to the exact job that needs them.
- Use protected environments, required reviewers and deployment branch restrictions for production.
- Use OIDC short-lived cloud credentials instead of static cloud secrets where possible.
- Never run untrusted pull-request code with production secrets or privileged self-hosted runners.
- Build immutable artifacts once; deploy/promote the same digest rather than rebuilding for production.
- Generate SBOM and artifact provenance; scan dependencies, container images and infrastructure configuration.
- Require signed release provenance and review for changes to workflows, Dockerfiles, migrations and deployment policies.
- Separate code review from production deployment approval.
- Protect default branch and release tags; require reviewed changes and prevent force-push.
- CI success is not a production security assessment; add staging smoke, load, restore and deployment rollback tests.

GitHub's own documentation supports requiring actions to be pinned to full-length commit SHAs because tags/branches are mutable references.

### 26.12 Monitoring, alerting and incident response

Create alerting for:
- API availability/error rate, latency, 429/5xx rates and unusual auth failures.
- Traffic/packet/bandwidth spikes, dropped packets, connection churn and provider mitigation events.
- CPU, memory, disk, file descriptors, socket/conntrack exhaustion and process restarts.
- PostgreSQL connection saturation, query latency, lock waits, replication/WAL lag and storage exhaustion.
- Backup age, backup upload failures, checksum failures, WAL archive gaps and restore drill failures.
- Unexpected privilege changes, new production credentials, secret access, key rotation failures and CI workflow modifications.
- DS heartbeat loss, unexpected build/protocol, server identity collision and admission anomalies.
- Certificate/DNS expiry, edge origin exposure and firewall drift.

Incident playbook:
1. Detect and classify severity; identify affected assets and trust boundary.
2. Preserve relevant logs/evidence with restricted access and accurate timestamps.
3. Contain: block abusive traffic at edge, revoke compromised credentials, isolate affected server/host, disable unsafe control-plane actions.
4. Maintain safe service: continue unaffected active matches where authority and integrity remain sound; stop new admissions if security decisions cannot be verified.
5. Eradicate root cause: patch, rotate secrets, rebuild from trusted artifact, remove persistence and verify provider access.
6. Recover from known-good infrastructure/backup; validate database integrity and account/security state.
7. Communicate with affected users/partners/regulators where required by law and policy.
8. Conduct post-incident review, update threat model, tests and runbooks.

Use NIST SP 800-61 Rev. 3 as the incident-response lifecycle reference; it supersedes Rev. 2 and integrates response into wider cybersecurity risk management.

### 26.13 Required pre-launch tests

- Direct-origin bypass blocked when edge proxy is enabled.
- Spoofed X-Forwarded-For cannot alter rate-limit identity.
- Proxy chain over 16 hops and malformed addresses fail closed.
- HTTP body/header/slow-client/concurrency limits resist resource exhaustion.
- Rate limits hold across multiple backend instances and tolerate legitimate bursts.
- Database port unreachable from public Internet and community server networks.
- Runtime DB role cannot create roles, alter ownership or read unrelated schemas.
- Secret scanning prevents credentials from entering Git history, CI logs and artifacts.
- Rotate and revoke each secret type without silently accepting revoked credentials.
- DDoS provider protects the exact UE UDP topology; origin cannot be attacked directly.
- UDP packet loss, latency, reordering and burst load do not break legitimate movement/gameplay or cause unsafe admission.
- Backup encryption, off-host upload, immutability, checksum verification and restore all work.
- PITR restores to a selected timestamp and passes application integrity checks.
- Database compromise, cloud credential leak, DS compromise and community server compromise have separate containment procedures.
- Active matches continue or terminate according to explicit policy during API/database/edge/allocator outages; no P2P fallback.
- Incident tabletop exercise and actual technical recovery drill are recorded before launch.

### 26.14 Decisions still open

Do not mark these as selected:
- Cloud/hosting provider and regions.
- L3/L4 UDP DDoS provider and actual supported game transport.
- API edge/WAF provider and private-origin method.
- Managed PostgreSQL vs self-managed PostgreSQL.
- Secret manager/KMS and key ownership.
- Numeric RPO/RTO, backup frequency and retention.
- PITR/WAL archiving and standby/failover architecture.
- Firewall ports and network topology.
- Monitoring/on-call provider and incident escalation.
- Production CI/CD runner and artifact registry.
- Whether community servers need any PSZ-operated management agent after Steam-native functionality is exhausted.

### 26.15 Implementation sequence

1. Freeze the production trust-boundary diagram and list all exposed ports/services.
2. Select providers only after verifying actual UDP game traffic and price/contract requirements.
3. Deploy API behind edge with private origin ingress; verify trusted proxy chain.
4. Put PostgreSQL on private network with least-privilege roles and TLS.
5. Move secrets to managed secret storage and implement rotation/revocation.
6. Add infrastructure-wide rate limits, concurrency budgets and alerting.
7. Establish encrypted off-host backups, WAL/PITR if needed, RPO/RTO and restore drills.
8. Harden CI action pinning, environment approvals, OIDC and artifact provenance.
9. Complete staging load/DDoS/failure-injection and incident exercises.
10. Only then approve production launch.

**Current status:** source audit and design only. No production DDoS provider, firewall, secret manager, managed DB, off-host backup, WAL archive, monitoring/on-call system, production deployment or recovery objective has been configured or verified.

### Official references reviewed

- OWASP Denial of Service Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Denial_of_Service_Cheat_Sheet.html
- OWASP Bot Management and Anti-Automation Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Bot_Management_and_Anti-Automation_Cheat_Sheet.html
- Cloudflare Spectrum DDoS protection (TCP/UDP, origin protection): https://developers.cloudflare.com/spectrum/about/ddos-for-spectrum/
- Cloudflare Spectrum product/plan limitations: https://developers.cloudflare.com/spectrum/
- Cloudflare Magic Transit DDoS protection: https://developers.cloudflare.com/magic-transit/ddos/
- PostgreSQL current Backup and Restore documentation: https://www.postgresql.org/docs/current/backup.html
- PostgreSQL 16 Continuous Archiving and PITR: https://www.postgresql.org/docs/16/continuous-archiving.html
- GitHub Actions security hardening: https://docs.github.com/en/actions/security-for-github-actions/security-guides/security-hardening-for-github-actions
- GitHub repository policy for requiring full-length action SHAs: https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/enabling-features-for-your-repository/managing-github-actions-settings-for-a-repository
- NIST SP 800-61 Rev. 3: https://csrc.nist.gov/pubs/sp/800/61/r3/final

Section status: research/design only; no production infrastructure changes or attack simulation performed.


## 27. Unreal Engine Dedicated Server Security, Isolation and Instance Trust Audit

### 27.1 Scope and security objective

This section audits the security boundary around a future UE 5.8 Linux Dedicated Server instance. It covers host/process isolation, filesystem and configuration protection, server-instance identity, authenticated readiness/heartbeat, admission binding, update integrity and compromise containment.

The objective is not to claim that a container makes an Unreal process trustworthy. The objective is to ensure that:
- a game process receives only the authority and data required for one assigned match;
- one compromised match process cannot directly control the host, neighboring matches, the backend database, the cloud account or the deployment control plane;
- the backend can distinguish a genuine, currently assigned server instance from a client, stale process, replayed message or unrelated server;
- only approved immutable server artifacts can be launched, and an update cannot silently replace a running match with unreviewed code;
- the matchmaker fails closed for new admissions when server identity or assignment cannot be verified.

This is a design audit. The repository inspected here is the Node.js/PostgreSQL server-directory backend. Its root contains backend source, migrations, scripts and CI configuration, but no Unreal project, UE target, Linux Dedicated Server binary, container image or hosting deployment. No UE process isolation or runtime server identity is currently implemented or testable in this repository.

### 27.2 Existing source findings and strict limits

The following are source-backed observations from the current `main` branch, not claims about a deployed production service:

- `src/service-request-auth.ts` implements an HMAC-SHA-256 request-signing/authentication design. The canonical message binds a key ID, HTTP method, exact request target, timestamp, nonce and SHA-256 body digest. The verifier checks a bounded clock skew, uses timing-safe signature comparison, checks permissions configured on the receiving side, and claims the nonce through a shared nonce-store interface.
- The service authentication model maps a key to a backend principal and a permission list. The caller does not get to choose its own principal or permissions in the signed request.
- `src/trusted-reservation-command.ts` resolves a player identity from a verified Steam/EOS proof and obtains the active allocation from trusted backend state. Client-supplied account, match or server IDs are not accepted as authority by this resolver.
- `src/server-config.ts` requires explicit backend secrets and validates minimum secret length, HTTPS origins, database SSL choice and trusted proxy addresses. Those are API-runtime settings, not a Dedicated Server deployment secret manager.
- `src/server.ts` starts the Node API and handles SIGINT/SIGTERM for that API process. This is not evidence that an Unreal Dedicated Server handles provider termination signals correctly.
- The current repository CI runs Node type-check, build, tests and a disposable PostgreSQL backup/restore check. It does not build, scan, sign, package, deploy or test a UE Dedicated Server artifact.

Important limitations:
- The service HMAC code is not automatically used by a UE server. No UE client/server integration or production key provisioning is present here.
- The reservation resolver shown above is not proof that a launched server process is genuine, isolated, uncompromised or assigned to the match it claims.
- A valid service credential proves possession of that credential under the configured verifier. It does not prove the process image, host kernel, container boundary or gameplay binary is uncompromised.
- No production instance registry, certificate authority, hardware-backed attestation, short-lived server credential issuer, hosting-provider identity binding or UE heartbeat consumer has been demonstrated by this repository audit.

### 27.3 Isolation unit: one match, one server workload

Initial production target:
- Run one official match per Dedicated Server process and per independently isolated workload.
- Prefer a separate container or stronger VM/microVM boundary per match. Select the exact isolation technology only after a UE 5.8 Linux prototype demonstrates compatibility and the provider's security model is reviewed.
- Do not run unrelated matches as separate processes under one shared privileged supervisor identity with broad filesystem, credential or network access.
- Do not treat a process boundary alone as sufficient isolation between mutually untrusted workloads sharing the same host kernel.
- Keep the host agent/orchestrator, artifact pull credentials, cloud control-plane credentials and deployment signing authority outside the game container/process.
- Never mount the Docker/container runtime socket, host root filesystem, host process namespace, host network namespace, cloud credential directory or orchestration control socket into the game workload.
- Do not run the game workload as privileged and do not grant `CAP_SYS_ADMIN`. Drop all Linux capabilities unless a documented UE runtime requirement proves a specific capability is necessary.
- Apply a restrictive seccomp profile and AppArmor/SELinux policy where supported; test compatibility instead of disabling the whole profile by default.
- Apply CPU, memory, PID-count, file-descriptor, disk and network limits to each workload. A match must not be able to exhaust host resources or starve unrelated matches.
- Use provider-level isolation and separate host pools for workloads with materially different trust levels. Community-hosted servers must not receive the same infrastructure credentials or control-plane privileges as official PSZ servers.

A container is a defense-in-depth boundary, not a substitute for host patching, kernel isolation, network policy, or per-instance credentials. Rootless containers and user namespaces are candidates, but their port-forwarding, UDP networking, cgroup and provider compatibility must be verified for the selected hosting stack.

### 27.4 Linux account, filesystem and process hardening

The Dedicated Server runtime must:
- run as a dedicated non-root UID/GID with no interactive shell and no reusable human login credential;
- have no sudo rule, setuid helper, package manager, compiler, debugger or build tool in the production runtime image unless a specific audited runtime dependency requires it;
- use an immutable/read-only application root filesystem; expose only explicitly required writable paths such as a bounded temporary directory and per-instance log/output directory;
- mount configuration and approved content read-only; never permit the game process to modify its executable, shared libraries, startup scripts, trust roots or deployment manifest;
- use restrictive ownership and permissions for every writable directory; never share writable paths between matches;
- avoid hostPath mounts and broad shared volumes; if persistent data is required, scope it to the single instance and match, and validate every path and file name;
- keep core dumps disabled or tightly controlled because process memory may contain credentials, player data and match state; crash diagnostics must be deliberately redacted and access-controlled;
- avoid logging bearer tokens, HMAC secrets, private keys, reservation credentials, raw platform proofs or complete environment dumps;
- use a minimal, pinned runtime base image and rebuild it for security updates; do not install packages dynamically when a match starts;
- use systemd sandboxing for non-container deployments where applicable, including options such as `NoNewPrivileges=`, `ProtectSystem=`, `ProtectHome=`, `PrivateTmp=`, `PrivateDevices=`, `RestrictSUIDSGID=`, `RestrictNamespaces=` and narrowly scoped writable paths. Each option must be checked against the actual UE runtime; unsupported or incompatible restrictions must be documented rather than silently removed.

Memory protection is defense in depth, not a promise that a compromised process cannot read its own secrets. Keep sensitive credentials short-lived, minimize their scope and lifetime, and avoid putting them in command-line arguments or crash-visible logs.

### 27.5 Network boundary and cloud metadata protection

For each official match workload:
- expose only the exact UDP gameplay endpoint/port allocated to that instance, plus narrowly defined outbound dependencies needed for authentication, telemetry or lifecycle;
- do not expose SSH, RCON, database ports, Docker API, Kubernetes API, provider control APIs or administrative web panels to players or the public game network;
- do not allow a match process to reach PostgreSQL, secret-manager administration endpoints, orchestration APIs, other match containers or host management services;
- deny access to cloud instance metadata endpoints from the game workload unless a provider requires a documented, tightly scoped alternative. Prefer the host agent or workload identity mechanism to obtain scoped credentials without exposing general cloud credentials to the game process;
- enforce egress policy at the host/provider network layer, not only inside Unreal code. Allowlist destinations where operationally feasible and monitor unexpected outbound connections;
- validate any URL, hostname or address supplied through configuration or player-controlled content to prevent server-side request forgery and access to internal services;
- bind the process to the assigned interface/port and reject unexpected port or endpoint changes;
- use provider firewall rules and network policy to prevent one match from scanning or reaching another match.

The exact UDP port range, transport, relay and DDoS provider remain open decisions from the earlier transport/infrastructure audits. Do not invent a universal port list before the UE 5.8 transport prototype and hosting provider are selected.

### 27.6 Dedicated Server identity, heartbeat and readiness

The backend must authenticate a server instance independently from player authentication and independently from a container-running signal.

Proposed lifecycle:
1. The trusted allocator creates an allocation record with a unique allocation ID, intended match ID, region, approved server build digest, gameplay protocol version and expiry.
2. The hosting control plane launches the exact approved image digest in a fresh workload boundary.
3. A trusted host agent or narrowly scoped bootstrap service obtains a short-lived, per-instance credential after verifying the allocation through the control plane.
4. The game process receives only the instance-scoped credential required for its own server-to-backend calls. It must not receive provider account keys, global HMAC keys, database credentials, Steam Publisher keys or secrets for other instances.
5. The process reports readiness only after UE networking, required map/content, match configuration and server-side admission validation are initialized.
6. The backend validates the credential, allocation state, instance ID, boot ID, build digest, protocol version, match binding, timestamp and anti-replay sequence before accepting readiness or heartbeat.
7. The backend marks the allocation ready only after all required checks pass. A provider reporting that a container is running is not sufficient.
8. On drain, the backend stops new admissions, allows the active match to finish or applies the documented termination policy, records the final result, revokes instance credentials and terminates the workload.

Heartbeat/admission messages should bind at least:
- server instance ID and unique boot ID (new for every process start);
- allocation ID and match ID;
- approved artifact/image digest and gameplay protocol version;
- message type and canonical payload digest;
- monotonic sequence or unique nonce, plus bounded timestamp;
- credential key ID and signature/authentication context.

Reject stale, duplicated, out-of-order, expired, wrong-match, wrong-build and revoked-instance messages. Do not accept a server-provided player count, match ID, build identity or readiness claim as trusted merely because it appears in a heartbeat; compare it with allocator-owned state.

A successful heartbeat proves that a holder of the current instance credential sent an accepted message. It does not, by itself, prove that the running binary is untampered. Stronger workload attestation is a separate provider/platform capability and must not be claimed until implemented and independently verified.

### 27.7 Credential design and server impersonation resistance

Required design:
- issue a unique credential per server instance/boot, not one global shared secret embedded in the game build;
- prefer short-lived asymmetric workload credentials or mutually authenticated TLS certificates issued after allocation verification; if HMAC remains the prototype, use a unique per-instance secret with strict permission scope and explicit expiry/revocation;
- store signing authority only in the trusted backend/control plane or protected host agent, never in the client build, public repository, container image, command line or shared config;
- bind the credential to one instance, one allocation and one permitted operation set; do not let a server credential create allocations, change global sanctions, access player account administration or query arbitrary matches;
- support overlap-safe rotation, immediate revocation and rejection of revoked key IDs; record issuance, use, rotation and revocation events without recording plaintext secrets;
- use one-time or narrowly scoped admission grants bound to the expected match and server instance. A grant for match A must not be replayable against match B or another server;
- keep player authentication distinct from server workload authentication. A player's Steam/EOS proof must not authenticate a server process, and a server credential must not authenticate a player;
- treat IP allowlisting as a secondary network control, not identity proof. Dynamic hosting addresses and shared NAT make IP-only server identity insufficient.

The current `service-request-auth.ts` HMAC/nonce implementation is a reusable backend pattern to study, not a completed Dedicated Server credential solution. The actual server principal registry, per-instance issuer, expiry/revocation store, UE signer, transport binding and hosting integration are absent from the inspected repository.

### 27.8 Configuration, secrets and content integrity

- Separate public gameplay configuration from secret configuration. Maps, rotation settings and bounded gameplay values may be delivered as typed, validated configuration; credentials and signing keys must use a dedicated secret-delivery channel.
- Validate configuration against a versioned schema and strict allowlist. Reject unknown fields, arbitrary file paths, shell fragments, executable paths, URLs to internal services and unbounded values.
- Bind the effective match configuration to the allocation and record its immutable revision/hash for audit.
- Do not allow a web panel or community-server owner to upload or execute arbitrary server binaries, scripts, plugins or shell commands on official infrastructure.
- Download artifacts only from the approved registry using immutable digests; verify signatures/provenance before launch. A mutable tag such as `latest` is not a release identity.
- Keep runtime image, cooked game content and configuration provenance linked to the release manifest defined in section 21.
- Treat maps, mods and community content as untrusted input. Official servers should load only approved content packages from an allowlisted manifest. Community server content must remain isolated from official matchmaking and official server credentials.
- Do not hot-patch executable files inside a running container. Replace the workload with a newly verified artifact through the controlled release process.

### 27.9 Update, restart and rollback safety

- Only the trusted orchestrator may request a server update. The game process cannot self-update or choose its next executable.
- Verify image digest, signature/provenance, source revision, UE/toolchain identity, gameplay protocol and release manifest before launch.
- Stage a new server artifact in a non-production environment; run compatibility, startup, network, admission, resource and security tests before promotion.
- Drain an existing match before replacement unless an emergency security incident requires immediate termination.
- Keep rollback targets immutable and previously verified. Rollback must not restore revoked credentials or re-enable a known-compromised image.
- On suspected artifact compromise, revoke the digest from deployment policy, stop new allocations, quarantine affected instances, rotate relevant credentials and preserve limited forensic evidence.
- Never pass untrusted user-controlled strings directly to a shell, container runtime or orchestration API. The allocator accepts typed, validated fields and maps them to fixed launch templates.

### 27.10 Compromise containment and failure policy

If one match process is compromised:
1. Mark the instance and allocation as quarantined; stop new player admissions.
2. Revoke that instance's credential and admission grants.
3. Isolate the workload network and stop or preserve it according to the incident evidence policy.
4. Do not revoke unrelated match credentials or expose global control-plane credentials to the affected host/process.
5. Check for lateral movement attempts, unexpected egress, filesystem writes, process creation, credential access and cross-instance traffic.
6. Rebuild the workload from a known-good immutable artifact on a clean host when host integrity is uncertain.
7. Rotate only credentials within the demonstrated or reasonably suspected blast radius; rotate broader infrastructure credentials if host/control-plane compromise cannot be excluded.
8. Reconcile allocations, player sessions and match results before allowing replacement capacity.

Availability rules:
- If the backend cannot verify instance identity, assignment or sanction/admission state, fail closed for new admissions.
- Do not fall back to player-hosted/P2P matches.
- An already-running match may continue only if its local authoritative simulation remains sound and the incident policy permits it; it must not gain new authority because the control plane is unavailable.
- If the host itself is compromised, process/container isolation on that host is no longer a sufficient trust boundary; evacuate or terminate affected workloads.

### 27.11 Required acceptance tests before production

Host/process isolation:
- verify the process UID/GID is non-root and has no sudo or interactive login;
- verify no Docker/container runtime socket, host root, host PID namespace, host network namespace or orchestration credentials are mounted;
- verify read-only root filesystem and that only declared writable paths are writable;
- verify capability drop, no-new-privileges, seccomp and AppArmor/SELinux policy with the actual UE binary;
- verify CPU, memory, PID, disk, file descriptor and network limits under load;
- verify one match cannot read or modify another match's files, memory, configuration or credentials;
- verify process/container compromise cannot reach the database, metadata service, cloud control plane or other match workloads.

Identity/admission:
- reject missing, expired, revoked, malformed and wrong-instance credentials;
- reject a valid credential used for a different allocation or match;
- reject replayed nonce/sequence, stale heartbeat, wrong boot ID and duplicate readiness;
- reject an unapproved build digest or incompatible gameplay protocol;
- prove that a player credential cannot authenticate a server and a server credential cannot authenticate a player;
- verify that a container-running event alone never marks a match ready;
- verify credential rotation and revocation during a live fleet rollout.

Artifact/update:
- reject mutable/unapproved image tags and digest mismatch;
- reject unsigned or invalidly attested artifacts according to the selected release policy;
- reject configuration schema violations, path traversal, shell injection and internal URL/SSRF attempts;
- verify safe drain, termination, replacement and rollback;
- verify that a compromised or revoked artifact cannot be relaunched by autoscaling.

Incident/failure:
- simulate one compromised match workload and verify neighboring matches and backend remain isolated;
- simulate host compromise and verify the control plane can quarantine the host and revoke its workloads;
- simulate backend/credential-issuer outage and verify no unsafe new admission;
- verify logs and crash artifacts do not expose credentials or unnecessary player data;
- conduct a documented incident exercise and record evidence, decisions and recovery results.

### 27.12 Decisions still open

Do not mark these as selected or implemented:
- hosting provider and whether it offers a suitable per-match VM, microVM or container isolation boundary;
- rootless container feasibility with the chosen UDP networking and provider;
- systemd versus container runtime deployment model;
- exact Linux distribution, kernel baseline, CIS benchmark profile and patch cadence;
- per-instance asymmetric credential issuer, certificate authority and key storage;
- whether provider workload identity or remote attestation is available and worth its cost/complexity;
- exact UDP port allocation and egress allowlist;
- crash dump policy and forensic retention;
- workload resource limits based on measured UE 5.8 server profiling;
- artifact signing/provenance implementation and registry;
- match drain timeout and emergency termination policy.

### 27.13 Implementation sequence

1. Build the first UE 5.8 Linux Dedicated Server and measure its actual runtime dependencies; do not copy a generic container profile blindly.
2. Select the hosting isolation primitive and document host, workload, agent, backend and player trust boundaries.
3. Create a minimal non-root runtime image with read-only root, bounded writable paths, dropped capabilities and tested syscall policy.
4. Implement allocator-owned server instance and boot identity records.
5. Implement per-instance credential issuance, expiry, rotation and revocation.
6. Bind readiness, heartbeat, allocation, build digest, protocol and admission to the same server-instance identity.
7. Add host-level egress and metadata protections plus resource quotas.
8. Add signed immutable artifact promotion and safe drain/replace/rollback.
9. Run the full acceptance matrix, including isolation and compromise simulations, on the selected provider.
10. Approve production only after independent review and recorded test evidence.

### Official references reviewed

- Epic Games, Setting Up Dedicated Servers (the currently surfaced setup article is explicitly UE 5.9, not UE 5.8; used only for general dedicated-server concepts, not as a UE 5.8 build procedure): https://dev.epicgames.com/documentation/en-us/unreal-engine/setting-up-dedicated-servers-in-unreal-engine
- Epic Games, Networking Overview for Unreal Engine (currently surfaced as UE 5.9): https://dev.epicgames.com/documentation/en-us/unreal-engine/networking-overview-for-unreal-engine
- Kubernetes, Configure a Security Context for a Pod or Container: https://kubernetes.io/docs/tasks/configure-pod-container/security-context/
- Docker, Engine security: https://docs.docker.com/engine/security/
- Docker, Rootless mode: https://docs.docker.com/engine/security/rootless/
- Docker, User namespace remapping: https://docs.docker.com/engine/security/userns-remap/
- Docker, Seccomp security profiles: https://docs.docker.com/engine/security/seccomp/
- systemd.exec sandboxing options: https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html
- OWASP Secrets Management Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html

Section status: research/design only. Backend source patterns were inspected; no UE 5.8 Dedicated Server code, Linux image, host policy, credential issuer, workload identity, provider integration, isolation test or compromise simulation has been implemented or executed.


## 28. UE 5.8 Gameplay Network Protocol, RPC Abuse and Untrusted Input Security Audit

### 28.1 Scope and evidence boundary

This section defines the security requirements for the future Plague-Strike Zombie UE 5.8 gameplay network protocol between Windows/Android/iOS clients and the authoritative Linux Dedicated Server.

It covers:
- client-to-server RPC authorization and validation;
- server authority over gameplay state;
- semantic replay, spoofing and out-of-order command handling;
- reliable RPC abuse and per-connection request floods;
- bounded serialization, arrays, strings, enums and numeric inputs;
- connection admission, disconnect and resource exhaustion behavior;
- server-to-client replication confidentiality and relevancy;
- hostile network testing, fuzzing and profiling.

Repository evidence:
- The GitHub repository tree contains Node.js backend source, migrations, scripts, tests and one backend CI workflow.
- It contains no `.uproject`, UE C++ source tree, `.Build.cs`, `.Target.cs`, UE config, gameplay RPC declarations, NetDriver customization or packaged client/server binary.
- The backend has service-request HMAC authentication with method/path/timestamp/nonce/body digest binding and atomic nonce-store abstraction; the reservation gateway composes that with trusted identity/allocation resolution.
- The backend's Steam login limiter is a shared PostgreSQL fixed-window limiter with defaults of 20 requests per trusted client key per 60 seconds. This is an HTTP login control, not a gameplay UDP/RPC limiter and must not be described as one.
- No UE packet, RPC, movement, firing, hit validation, gameplay flood-control or serializer security has been implemented or tested in this repository.

The current evidence therefore supports a requirements/design audit only. It does not establish the exact UE 5.8 runtime defaults, packet limits, serializer behavior or project-level network configuration. Those must be confirmed against the pinned UE 5.8 engine source and the actual PSZ project once available.

### 28.2 Trust model and protocol invariants

The Dedicated Server is authoritative for all gameplay outcomes. A client sends input intent and requests; it does not send authoritative results.

Client-originated information is untrusted, including:
- claimed position, velocity, acceleration, movement mode, jump state or movement timestamps;
- claimed weapon, ammo, fire interval, recoil result, projectile origin, hit target, hit bone, damage or penetration result;
- claimed health, armor, infection state, team, class, inventory, equipment, cooldown or purchase result;
- claimed objective progress, round state, score, currency, unlock or entitlement;
- client wall-clock time, latency estimate, packet sequence, actor reference or object identifier;
- client-reported anti-cheat verdict, report count or evidence summary.

The server must derive or validate every consequential state transition from authoritative state, accepted input, server time and server-owned rules.

Non-negotiable invariants:
1. A client cannot choose the account, player controller, pawn, weapon owner or server-side actor on whose behalf an action executes.
2. A client cannot grant itself ownership, authority, possession, team membership, inventory, health, ammo, damage, currency or objective completion.
3. The server resolves the caller from the actual network connection and actor ownership, then checks gameplay permission and current state.
4. The server validates action state at execution time, not only when a UI button was pressed or when a client originally requested the action.
5. Client-provided coordinates and timestamps are hints/inputs subject to server rules, not proof.
6. Rejected or malformed actions do not partially mutate authoritative state.
7. Repeated invalid input must have bounded CPU, memory, log and bandwidth cost.
8. Server-originated replicated state must not disclose secrets or hidden information to clients that are not authorized to receive it.

### 28.3 RPC ownership is routing, not gameplay authorization

Unreal RPC ownership determines where an RPC is routed and whether a remote call is accepted for an actor/connection. It does not prove that the requested gameplay action is legitimate.

For every client-to-server RPC:
- use a replicated actor/component with a deliberate owning connection;
- resolve the caller through the server-side connection and actor ownership;
- reject null, stale, destroyed, wrong-world, wrong-owner or unexpected actor references;
- validate that the player is connected, authenticated for the match, admitted, not pending removal, and in the correct round/state;
- validate team, class, life state, stun/freeze/infection state, weapon ownership, equipment ownership and action cooldown as applicable;
- validate distance, line of sight, server-observed movement and target relevancy where the action requires them;
- enforce action-specific rate and concurrency limits;
- ensure that the server's authoritative state transition is atomic or otherwise cannot be partially applied by a rejected request.

Do not treat `HasAuthority()` alone as the full authorization check. It identifies local authority context; it does not establish that the caller owns the requested pawn, has the right item, is close enough, is alive, or is allowed to perform the action.

Server RPC validation macros/functions may provide an additional early rejection hook where supported by the pinned UE 5.8 API, but they are not a replacement for explicit gameplay checks in the server-side implementation. Confirm the exact API behavior and disconnect semantics against UE 5.8 source before adopting it. Do not assume current UE 5.9 documentation proves identical UE 5.8 behavior.

### 28.4 Proposed RPC classification and policy matrix

This is a required design registry, not an implemented RPC inventory. Each actual RPC must be added to a version-controlled registry before implementation and reviewed when its signature or behavior changes.

| RPC/action family | Client sends | Server must verify | Reliability policy candidate |
|---|---|---|---|
| Move / look / movement input | bounded input intent, view direction, input sequence | connection-to-pawn ownership, finite/range checks, movement mode, acceleration/speed/air-control envelope, server collision and time step | high-frequency unreliable input with bounded redundancy/sequence handling; never reliable per-frame movement |
| Jump / crouch / walk / bhop | button state or discrete intent | grounded/airborne state, cooldown/transition rules, stamina or mode constraints if any, server movement simulation | unreliable or input-state replication; no trusted client velocity result |
| Fire request | weapon action intent, bounded aim data, command sequence | active weapon, ammo, fire mode, cadence, reload state, server-observed muzzle transform, aim limits, team/life state, per-weapon rate | unreliable for high-frequency fire intent where loss is acceptable; server-owned shot result |
| Reload / switch weapon | slot/action intent | inventory ownership, current weapon state, ammo, transition duration, action cooldown | reliable only for discrete state transition if required; idempotent command semantics |
| Use item / grenade / mine | item slot and bounded aim/placement intent | ownership, count, cooldown, allowed surface/range, match phase, server placement/collision | discrete reliable command only if required; duplicate command must not consume twice |
| Interact / objective | target reference and interaction intent | target validity/relevancy, distance, line of sight, team, phase, interaction duration and exclusivity | discrete reliable request with idempotent result |
| Purchase / equip | catalog item ID and requested slot | server catalog, phase, funds/entitlement, team/class rules, inventory capacity, transaction idempotency | reliable discrete command; server-authoritative transaction |
| Report / moderation UI | report category and bounded text/evidence references | authenticated account, rate limit, schema, evidence reference ownership | separate HTTPS control-plane API, not gameplay RPC |
| Cosmetic effects | bounded effect/event intent only when needed | action already approved by server; effect must not mutate gameplay | unreliable, server-originated multicast only where relevant |
| Match/session control | no client authority | backend/server control-plane identity and allocation | never exposed as a player gameplay RPC |

Reliability must be selected by semantics, not by convenience. Epic's surfaced RPC documentation explains that reliable calls are resent/ordered and consume additional bandwidth; unreliable calls may be dropped and do not guarantee order. Excessive reliable traffic can therefore create head-of-line pressure and bandwidth amplification. The exact UE 5.8 implementation and limits still require source verification.

### 28.5 Movement protocol and intended skill mechanics

PSZ intentionally plans CS-like manual bunny hopping, air strafing, long-jump skill, crouch and quiet-walk behavior. Anti-cheat validation must preserve these mechanics rather than imposing generic shooter assumptions.

The client may send bounded movement input, view direction and input sequence. It must not dictate authoritative position, velocity, acceleration, jump impulse, friction, air control or landing outcome.

The server must:
- simulate or validate movement using the authoritative movement rules and server time step;
- define explicit movement envelopes for ground speed, air acceleration, friction, jump transitions, crouch, walk and long-jump mechanics;
- account for legitimate latency, jitter, packet loss, correction and clock drift;
- distinguish a legal skillful movement sequence from impossible acceleration, teleportation, collision bypass, speed injection or repeated state transitions;
- validate collision against server world geometry and server-known movement mode;
- keep any client prediction/reconciliation state separate from authoritative server state;
- avoid trusting client-supplied frame delta or wall-clock timestamps to extend movement allowances;
- record bounded diagnostic samples for review without turning one outlier into an automatic global ban.

Movement envelopes must be derived from the actual tuned PSZ movement model and tested across PC/mobile input profiles. No numerical speed, acceleration, tolerance or ping threshold is selected in this research section.

### 28.6 Shooting, hit claims and combat RPCs

The client may communicate a fire action and bounded aim/input intent. The server decides whether a shot exists and what it does.

Server-side validation should cover:
- weapon ownership and current active slot;
- ammo, reload, cooldown, fire mode and round state;
- legal fire cadence using server time and weapon configuration;
- muzzle/eye origin derived from authoritative character/weapon state, with explicitly bounded client view/aim contribution;
- aim direction normalization and finite numeric values;
- line-of-sight, collision, range, team and target eligibility;
- server-side hit detection or a carefully bounded server rewind/lag-compensation model;
- penetration material, weapon penetration parameters and remaining penetration budget;
- damage, armor, infection, knockback and kill attribution.

Never accept a client-provided `HitResult`, target health, damage amount, penetration outcome, kill flag or ammo decrement as authoritative. A client may send an aim ray or shot sequence as an input; the server independently resolves the result.

If server rewind is later implemented, it must use server-recorded history with bounded rewind window and validated command timing. Do not let the client choose arbitrary historical timestamps or rewind another player beyond the server's policy. The rewind window and interpolation policy remain open until latency testing and combat design establish them.

### 28.7 Semantic replay, duplicate commands and out-of-order input

The underlying transport may provide packet sequencing/reliability behavior, but application actions still need semantic idempotency where duplicate execution would change game state.

Required controls:
- use server-issued match/session context and the actual owning connection;
- use bounded per-connection command sequence numbers for discrete state-changing actions where duplicate/reorder handling matters;
- bind a command to the active match, player connection generation and relevant actor/weapon state;
- reject stale, future-out-of-window, duplicate or cross-session commands;
- reset command state safely when a connection reconnects or a new match/possession generation begins;
- make purchases, item consumption, reload transitions, objective interactions and reservation/admission effects idempotent;
- never use a client-generated sequence number as authentication or identity proof;
- do not implement an unnecessary second cryptographic packet protocol on top of Unreal's transport without a documented threat model. Application sequence numbers are for semantic freshness/idempotency, not a replacement for transport security.

### 28.8 Flood, spam and resource-exhaustion controls

Use multiple layers:
- provider/edge UDP DDoS protection and firewalling for volumetric traffic;
- connection admission limits before expensive gameplay initialization;
- per-IP and per-connection handshake/connection attempt budgets;
- per-connection and per-RPC-family token buckets or leaky buckets with burst and sustained rates;
- separate budgets for cheap input updates, expensive traces/physics, inventory transactions and server-to-client effects;
- global server CPU/time budgets for network-driven gameplay work;
- bounded concurrent asynchronous operations and bounded queues;
- packet/connection idle timeouts and maximum connections appropriate to the actual match size;
- disconnect or temporary quarantine for sustained abusive rates, with escalation based on repeated behavior and context;
- structured, sampled security telemetry with rate-limited logs to avoid log-amplification attacks.

Do not use a single global limit for all RPCs. Movement and view input are high-frequency by design; purchase, equip, report and objective requests are low-frequency state transitions. Each family needs a separate budget based on measured legitimate behavior.

Reliable RPCs should be reserved for low-frequency transitions that require delivery. Do not make every movement, aim, fire, cosmetic or telemetry update reliable. Repeated reliable RPC abuse must be bounded and tested because retransmission and ordering can increase pressure on the connection and server.

The current backend's PostgreSQL HTTP rate limiter does not protect the UE UDP gameplay path. Gameplay flood protection must be implemented at the hosting/network edge and in the UE server connection/RPC processing path.

### 28.9 Bounded serialization and hostile payload handling

Every network-exposed structure must have a documented maximum:
- array and collection lengths;
- string and text byte lengths;
- enum values and bitfields;
- nested object depth/number of references;
- numeric ranges and finite-value requirements;
- number of actors/objects referenced per command;
- custom payload size and parsing work;
- number of outstanding requests per connection.

Rules:
- reject NaN, positive/negative infinity, overflow, invalid normalization and out-of-range numeric values before physics or gameplay calculations;
- validate enums against an explicit allowlist; never use an arbitrary integer as an unchecked enum;
- bound strings by encoded byte length as well as character count, and avoid accepting arbitrary paths, URLs or executable content in gameplay messages;
- bound dynamic arrays before allocation/iteration; reject oversized collections instead of truncating them silently where truncation could change meaning;
- avoid expensive object lookup, disk I/O, database calls or synchronous asset loading directly from an untrusted RPC;
- use stable server-owned identifiers or validated object references; verify that the referenced object belongs to the current world/match and is relevant/authorized for the caller;
- keep custom serialization deterministic, versioned and fuzz-tested;
- never serialize secret credentials, private keys, session tokens, internal admin metadata or hidden player data into replicated properties.

Do not invent packet-size constants here. Determine safe limits from UE 5.8 transport/packet-handler source, actual PSZ payload design, MTU/fragmentation behavior and provider network tests. Add project-specific limits explicitly and verify them under packet loss and fragmentation conditions.

### 28.10 Replication confidentiality and information exposure

Server authority prevents clients from changing the true state, but replication can still leak information.

- Use owner-only replication conditions for private inventory, account-linked state and owner-specific action results.
- Use relevancy, team/phase visibility and dormancy intentionally for players, infected, weapons, mines, objectives and hidden entities.
- Do not replicate hidden enemy positions, hidden equipment, spectator-only information or moderator/admin metadata to unauthorized clients and rely on the UI to hide it.
- Avoid putting secret or private values in replicated structs, actor names, debug strings, RPC payloads, error text or client-readable logs.
- Treat NetMulticast as a fan-out mechanism, not a trust boundary. Only the server should originate gameplay-relevant multicast effects, and clients must not be able to turn cosmetic events into authoritative state changes.
- Review owner changes, possession changes, actor destruction, reconnect and spectator transitions for stale ownership/relevancy leaks.
- Add tests that inspect actual client-visible replicated state, not only whether the UI displays the correct result.

### 28.11 Iris and replication-system selection

Epic's UE 5.8 documentation identifies Iris as an opt-in replication system that coexists with the existing replication system; it describes server-authoritative replication and the Iris filtering, prioritization and serialization components.

This audit does not select Iris as a security feature. Iris is a replication architecture/performance option, not a substitute for server-side gameplay authorization, bounded input validation, RPC rate limiting or transport-edge DDoS controls.

For PSZ:
- prototype the baseline replication system first unless a measured requirement justifies Iris;
- if Iris is evaluated, compare identical gameplay/security test cases on the legacy and Iris paths;
- verify actor ownership, RPC behavior, filtering/relevancy, serializer behavior, subobjects, dormancy, reconnect and bandwidth under UE 5.8;
- keep security policy in gameplay/server code and test it independently of the selected replication backend;
- do not enable an experimental/opt-in replication path in production solely on a general performance claim.

No replication-system selection is made in this audit.

### 28.12 Abuse telemetry, disconnect policy and false-positive safeguards

Record security-relevant events with bounded, privacy-minimized fields:
- connection/session generation and pseudonymous account reference;
- RPC family and server-side rejection reason code;
- server tick/time and relevant authoritative state;
- rate bucket state and whether the request was malformed, unauthorized, stale or out of budget;
- a limited diagnostic context sufficient to reproduce the event.

Do not log every packet or dump raw payloads. Logs must be sampled/rate-limited, access-controlled and follow the privacy/retention requirements from the earlier privacy audit.

Suggested response tiers:
- malformed payload, invalid enum, non-finite number or impossible object reference: reject without state mutation; increment bounded counters;
- isolated out-of-state action: reject and record low-severity telemetry;
- sustained RPC-family flood: apply per-connection throttling and, if continued, disconnect;
- repeated exploit pattern with corroborating server evidence: preserve bounded evidence for human review and sanctions policy;
- confirmed compromise or active server-impacting exploit: contain the connection/instance under incident policy.

Do not issue a permanent/global sanction solely because of one rejected RPC, one high-ping correction, one packet-loss burst or one statistical anomaly. Preserve appeal and review requirements from section 23.

### 28.13 Required test and fuzz matrix

Protocol authorization:
- invoke each Server RPC from a non-owning connection;
- invoke against another player's pawn, weapon, inventory, objective or actor;
- invoke after death, disconnect, possession change, round transition and actor destruction;
- invoke while frozen, infected, spectating, stunned or otherwise in a disallowed state;
- attempt client-originated NetMulticast/authority-only state changes;
- verify rejected requests leave all authoritative state unchanged.

Movement/combat:
- test legal manual bhop, air-strafing, long-jump, crouch and walk at low/high latency;
- test impossible acceleration, teleport, collision bypass, invalid movement mode and forged time steps;
- replay fire/reload/switch/use commands;
- test fire cadence, empty ammo, reload interruption, invalid weapon ownership, invalid aim values and forged hit claims;
- test target/team/range/line-of-sight and penetration boundaries;
- verify server rewind cannot be selected or extended arbitrarily by a client.

Protocol robustness:
- malformed/truncated/oversized payloads;
- NaN/infinity/extreme integer values;
- invalid enum values, huge arrays, long strings, nested/duplicate references;
- duplicate, stale, future and reordered command sequences;
- connection churn, reconnect and stale session-generation messages;
- packet duplication, loss, reordering, jitter and fragmentation;
- fuzz custom serializers and every custom payload parser.

Flood/resource controls:
- sustained and burst RPC floods by family;
- mixed low-cost and expensive requests;
- reliable RPC saturation;
- connection/handshake flood and slow-client behavior;
- server CPU, memory, queue depth, packet rate, bandwidth and tick-time under attack;
- verify one abusive connection cannot starve all other players or the match simulation;
- verify rate-limit counters and logs themselves cannot become an amplification vector.

Replication confidentiality:
- verify hidden enemy, team-only, owner-only, spectator and moderator data are not present in unauthorized client state;
- inspect actor relevancy and ownership transitions during reconnect, possession and death;
- verify no credentials or private data appear in packet captures, replicated properties or client logs.

### 28.14 Implementation sequence and acceptance gates

1. Pin UE 5.8 source/toolchain and create the actual PSZ C++ project with Dedicated Server target.
2. Create a version-controlled RPC registry with function owner, direction, payload schema, reliability, permission checks, state checks, rate budget, response behavior and tests.
3. Implement the server-side validation layer and shared bounded input validators.
4. Implement authoritative movement and combat commands; test PSZ's intended movement skill envelope before anti-cheat thresholds are finalized.
5. Add per-connection/per-RPC-family rate budgets and bounded telemetry.
6. Add application-level idempotency/sequence handling only for discrete actions where it is required.
7. Audit replication conditions and information disclosure for every replicated gameplay object.
8. Add custom serializer fuzz tests and hostile network automation.
9. Profile representative matches with Networking Insights/Network Profiler and validate CPU/bandwidth budgets.
10. Run network emulation with loss, duplication, reordering, jitter and high latency; repeat on Windows, Android, iOS and Linux Dedicated Server.
11. Run external security review and record all accepted/rejected findings before production.

Production gate: no critical/high unmitigated RPC authorization, parser, replay, resource-exhaustion or replication-confidentiality finding; no gameplay action accepted solely on client authority; no test result inferred from documentation alone.

### 28.15 Official references and version notes

- Epic Games, Introduction to Iris in Unreal Engine 5.8: https://dev.epicgames.com/documentation/unreal-engine/introduction-to-iris-in-unreal-engine
  - This surfaced source is explicitly versioned UE 5.8 and supports the limited claims that Iris is opt-in/coexists with legacy replication and describes server-authoritative replication architecture.
- Epic Games, Remote Procedure Calls (currently surfaced UE 5.9): https://dev.epicgames.com/documentation/en-us/unreal-engine/remote-procedure-calls-in-unreal-engine
  - Used for general RPC ownership/routing and reliable/unreliable concepts only. Exact UE 5.8 API and validation behavior must be confirmed against the pinned engine source before implementation.
- Epic Games, Network Emulation (currently surfaced UE 5.9): https://dev.epicgames.com/documentation/en-us/unreal-engine/using-network-emulation-in-unreal-engine
  - Documents lag, loss, duplication, reordering and jitter simulation; the listed severe test profile is a test recommendation, not a PSZ production network threshold.
- Epic Games, Network Profiler (currently surfaced UE 5.9): https://dev.epicgames.com/documentation/en-us/unreal-engine/using-the-network-profiler-in-unreal-engine
  - Documents runtime capture and per-actor/property/RPC bandwidth analysis.
- Epic Games, Testing and Debugging Networked Games (currently surfaced UE 5.9): https://dev.epicgames.com/documentation/en-us/unreal-engine/testing-and-debugging-networked-games-in-unreal-engine
- OWASP Denial of Service Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Denial_of_Service_Cheat_Sheet.html

Section status: research/design only. No UE 5.8 gameplay RPC, packet handler, serializer, movement validator, combat validator, RPC limiter, Iris configuration or cross-platform network test has been implemented or executed.


---

## 29. Cross-Platform Client Integrity, Tampering and Anti-Cheat Platform Boundary Audit

### 29.1 Scope and security objective

This section audits defensive controls for a user-controlled game client across Windows PC, Android and iOS. Threats include modified executable or package files, altered game assets/configuration, runtime memory modification, injected or hooked code, debugger/instrumentation interference, counterfeit clients, replayed integrity evidence and abuse of accessibility/overlay/streaming software.

The objective is not to make a client impossible to modify. A client runs on hardware and an operating system the player controls; local checks can be bypassed by a sufficiently capable attacker. The objective is layered risk reduction while keeping gameplay authority on the Linux Dedicated Server and preserving legitimate players' access.

Security invariant: no client integrity verdict, anti-cheat result, signed package, file hash, platform attestation or local detection is proof that a gameplay action is valid. Server-side movement, weapon, hit, inventory, objective and match-state validation from sections 22 and 28 remains mandatory.

### 29.2 Current repository evidence and implementation status

The current repository tree contains the Node.js/PostgreSQL backend and its CI workflow. It contains no Unreal project, Windows client, Android/iOS package, Linux Dedicated Server binary, anti-cheat SDK integration, asset manifest generator, platform attestation verifier or client telemetry pipeline.

The backend source previously inspected contains Steam authentication and service-request authentication modules. These establish identity/session and backend-service trust boundaries; they do not measure client memory, loaded modules, executable integrity or packaged assets.

Consequently:
- No PC anti-cheat provider is integrated or selected.
- No Android Play Integrity verifier or Apple App Attest verifier exists.
- No client executable/package signing, asset manifest, runtime integrity monitor or update verification has been implemented in this repository.
- No DLL/shared-library injection detection, memory-tamper detection, debugger/overlay compatibility test or rooted/jailbroken-device policy has been implemented.
- No UE 5.8 client or server build exists here; platform behavior cannot be claimed as tested.

### 29.3 Windows PC threat model and controls

Threats to consider:
- Replaced or patched executable/DLL files, modified pak/container assets, altered configuration and unauthorized plugins.
- Runtime memory edits to local variables, function hooks, injected modules, debugger-assisted control-flow changes and external process manipulation.
- Forged or replayed client-integrity reports, local clock manipulation and attempts to suppress telemetry.
- Legitimate software that can resemble instrumentation: GPU overlays, capture/streaming tools, accessibility tools, input remappers, performance monitors, RGB utilities, audio tools, debuggers used by developers and security software.

Recommended layers:
1. Sign all distributable executables and relevant installer/update artifacts with a managed code-signing identity. Protect signing keys outside source control and build workers; use short-lived/managed signing where feasible. Verify signatures and publisher identity in the updater/launcher before execution. A valid signature establishes publisher/artifact provenance, not that the running process is unmodified.
2. Generate a release manifest from the trusted build pipeline. Bind release ID, platform, architecture, executable and content package hashes, signing identity, minimum supported protocol, content schema and manifest version. Sign the manifest separately. The client may verify it locally, but the server must never accept a client-supplied hash as proof of its own integrity.
3. Use Steam distribution/build identity where applicable and validate the expected product/build through the platform's supported authentication and distribution mechanisms. Treat Steam authentication as account/session proof, not as a generic memory-integrity attestation.
4. Evaluate a supported PC anti-cheat product as a defense-in-depth layer. Require documented compatibility with Windows versions, architecture, distribution, server topology, privacy requirements, deployment model and the chosen UE 5.8 toolchain before selection. Keep its result separate from gameplay validation and PSZ sanctions policy.
5. Keep secrets, authoritative economy state, weapon parameters, damage, match outcomes and trust decisions out of the client. Obfuscation and anti-debugging may increase reverse-engineering cost but do not create a trust boundary.
6. Use staged update delivery, signed manifests, atomic installation, rollback-safe content activation and server-side minimum-build/protocol enforcement. Reject stale or revoked release IDs at admission where required; never rely only on a client UI warning.
7. Treat runtime module/memory signals as risk indicators with provenance and confidence, not as standalone proof. Correlate with server-observed impossible actions and repeatable evidence.

Windows code signing note: Microsoft's Smart App Control guidance says trusted publisher certificates and signing help Windows assess publisher/content trust. This does not attest the runtime memory image or prove that a signed process has not been instrumented. The project's release pipeline must protect the signing key and verify final artifacts after packaging.

### 29.4 DLL injection, memory modification and instrumentation policy

The security design should recognize the threat classes without treating every tool that interacts with a process as malicious.

- Memory modification and function hooking can alter local presentation, input, prediction or local checks. The server must independently validate every consequential gameplay action.
- DLL injection or other code loading can alter execution after a package was correctly signed. Package signature verification alone does not detect every runtime change.
- Debugger and instrumentation signals can be useful for risk scoring, but aggressive process termination or automatic bans can affect legitimate developers, accessibility users, streamers, capture software and security tools.
- Do not publish a brittle allow/deny list of process names as a security boundary. Names can change and benign software can share broad technical characteristics with malicious tooling.
- If a provider requires kernel-level components, evaluate driver signing, privilege, data collection, uninstall behavior, OS compatibility, crash impact, vendor incident history and support burden before adoption. No kernel driver requirement is approved by this audit.
- Do not collect full process lists, memory dumps, file contents or unrelated application data by default. Any narrowly scoped telemetry requires documented purpose, minimization, retention, access controls and player-facing disclosure.

No bypass or evasion procedure is specified. These are defensive requirements and review criteria only.

### 29.5 Android controls and limitations

Google Play Integrity can provide backend-verifiable signals about app recognition, signing certificate, version, Play entitlement and device integrity. The backend must verify the token with Google's supported server-side flow, bind the request to a fresh server challenge/request hash, enforce replay protection and validate expected package/certificate/version values.

Recommended PSZ policy:
- Treat `PLAY_RECOGNIZED`, device-integrity labels and licensing verdicts as separate signals; do not collapse them into a single universal "clean device" boolean.
- Treat `UNRECOGNIZED_VERSION`, missing/unevaluated verdicts and weak device signals as risk states requiring policy handling, not automatic proof of cheating.
- Decide separately whether a user may play official ranked matches, unranked matches, training or offline modes. Avoid making a single integrity outage or unsupported device permanently lock an account.
- Use app signing and Play App Signing correctly; bind expected certificate digest and package name in backend policy. Keep release keys protected and document key-rotation/recovery.
- Verify that integrity requests are fresh, action-bound and rate-limited. Do not accept a static client-generated "integrity passed" flag.
- Avoid relying on undocumented root/hook detection as the primary control. Device diversity and OS variants create compatibility and false-positive risks.

Play Integrity is an optional platform-specific signal, not a universal anti-cheat for PC/iOS and not a replacement for server-side gameplay checks.

### 29.6 iOS controls and limitations

Apple App Attest allows an app instance to create an attested key and send an attestation to the developer's server. The server validates the attestation chain and application identity, stores the public key, and verifies later signed assertions. Apple documents one-time challenges and monotonic counters as replay protections.

Recommended PSZ policy:
- Implement server-generated one-time challenges; bind assertions to the request/action context and verify signatures and increasing counters server-side.
- Associate attested keys with a PSZ account and device record without treating a device key as the user's account identity.
- Support multiple devices per account, key rotation, revoked/lost devices and account recovery.
- Keep development and production attestation environments separate.
- Check `DCAppAttestService.isSupported`; Apple explicitly says not all devices support App Attest. Provide a documented fallback/risk policy rather than treating unsupported status as cheating.
- Treat App Attest as evidence about a legitimate app instance and signed request, not as proof that every gameplay value is honest or that no runtime manipulation is possible.
- Minimize device binding and retention; disclose purposes and provide account/device management and appeal paths.

App Attest does not create a cross-platform solution and must not be assumed available on every Apple device or distribution context.

### 29.7 Content integrity, asset manifests and update pipeline

The trusted build pipeline should produce a signed release manifest after packaging, not accept a manifest generated by the client. The manifest should identify:
- PSZ release ID and platform/architecture;
- UE engine/toolchain identity (pinned UE 5.8), source commit and build pipeline identity;
- executable and required content package digests;
- signing certificate/key identity and signature algorithm;
- gameplay protocol and content schema compatibility;
- manifest version, creation time and revocation/minimum-version metadata.

Client-side verification can detect accidental corruption and many unauthorized package modifications before launch or update. It is not a sufficient anti-cheat boundary: a compromised process can potentially alter what it reports or what it uses after verification.

Server-side policy should:
- accept only supported release/protocol combinations for official matchmaking;
- bind match admission to the authenticated account/session and server-issued admission grant;
- reject revoked or incompatible builds where the policy requires;
- never accept client-reported asset hashes as proof of runtime integrity;
- maintain a controlled emergency revocation path for compromised releases;
- separate cosmetic/content compatibility from gameplay protocol compatibility where safe.

Updates should be downloaded over authenticated transport, verified against a trusted signed manifest, staged, then activated atomically. Failed verification must leave the last known-good installation intact. Avoid self-updating arbitrary executable code from an unauthenticated source.

### 29.8 Shared cross-platform trust architecture

The recommended architecture is layered and provider-neutral:

| Layer | Windows PC | Android | iOS | Authority |
|---|---|---|---|---|
| Distribution identity | Steam build/distribution + signed artifacts | Play distribution/app signing | App Store signing | Platform + release pipeline |
| App/package integrity | Signed release manifest and local verification | Play Integrity app verdict | App Attest app identity | Platform/backend verification |
| Runtime anti-cheat | Candidate provider, subject to compatibility review | Platform signals + server behavior | App Attest assertions + server behavior | Risk signal only |
| Gameplay truth | Server validation | Server validation | Server validation | Linux Dedicated Server |
| Account identity | PSZ canonical account linked to provider | Same canonical account via approved login flow | Same canonical account via approved login flow | PSZ backend |
| Sanctions | PSZ policy and appeal workflow | Same policy | Same policy | PSZ backend; server enforcement |

A provider-specific integrity verdict must be bound to a fresh backend challenge, authenticated account/session, platform, app/build identity and relevant action. The backend must prevent replay, cross-account reuse and cross-platform substitution. Do not make client integrity tokens reusable as long-lived admission credentials.

### 29.9 Anti-cheat provider decision gate

Current Epic EOS Anti-Cheat documentation explicitly lists Android, iOS and Linux ARM64 client interface as unsupported. It also documents requirements including EOS SDK 1.15+, a 64-bit OS and a Windows bootstrapper version requirement. Therefore EOS Anti-Cheat cannot be the single anti-cheat solution for the planned Windows + Android + iOS client matrix and Linux Dedicated Server environment.

This does not invalidate the previously selected plan to evaluate EOS for identity/session services. EOS Connect/Sessions and EOS Anti-Cheat are separate capabilities.

For PSZ:
- Do not select EOS Anti-Cheat as the universal solution.
- It may be evaluated as a Windows PC-only defense-in-depth candidate, subject to current provider terms, technical integration, distribution requirements, privacy and actual UE 5.8 testing.
- Do not assume Steam VAC is automatically active because the game uses Steamworks. Valve's documentation requires the relevant Steamworks anti-cheat configuration/authentication integration and describes developer reporting responsibilities. VAC/Game Bans also carry platform-visible and account-level consequences; they require a separate policy decision and should not be enabled casually.
- Keep PSZ's global sanction system authoritative for cross-platform enforcement, with provider bans considered only through an explicit policy/integration review. A platform-specific ban must not silently replace PSZ's evidence, appeal and scope requirements.
- Compare any future vendor on coverage, client privilege, kernel driver, Linux server support, mobile limitations, privacy, accessibility compatibility, false-positive handling, appeals, cost, operational support and ability to disable/rollback safely.

### 29.10 Accessibility, overlays, streaming and false-positive safeguards

The game should not automatically ban or permanently block a player solely because an overlay, capture tool, accessibility utility, input device driver, debugger, emulator, rooted/jailbroken signal or missing attestation verdict is observed.

Required safeguards:
- Maintain a compatibility test matrix for common GPU overlays, screen capture/streaming, voice chat, accessibility, controller/input remapping and performance tools.
- Distinguish technical incompatibility, integrity uncertainty, policy violation and confirmed gameplay cheating.
- Use graduated responses: allow, log a minimized risk event, require re-authentication/attestation, restrict only high-risk competitive queues, disconnect with a clear retry path, or refer evidence for human review.
- Never convert a single low-confidence client signal into an irreversible global ban.
- Provide reason codes, evidence review, expiry/reversal, appeal and audit trail consistent with section 23.
- Provide an outage/fallback policy for platform attestation service downtime and unsupported devices.
- Avoid collecting unrelated process or personal data; retain only signals needed for a documented security purpose.

### 29.11 Proposed acceptance and security test matrix

Before release, test at minimum:

1. Modified executable, replaced dynamic library, altered asset package and corrupted update manifest are detected by the appropriate local verification path.
2. A client cannot gain gameplay authority by patching local health, ammo, movement, recoil, hit result, damage or inventory values.
3. Replayed, expired, wrong-account, wrong-platform, wrong-build and wrong-action attestation payloads are rejected by backend verification.
4. Missing/unsupported/temporarily unavailable platform attestation follows the documented fallback policy and does not silently become a permanent account sanction.
5. Multiple devices, reinstall, app update, key rotation, lost device and account recovery work without allowing device-key reassignment or assertion replay.
6. Windows signed release artifacts are verified after packaging; signing-key compromise and release revocation procedures are rehearsed.
7. Legitimate overlays, capture, streaming, accessibility, input and security tools do not trigger unjustified bans or block ordinary play.
8. Client telemetry is minimized, access-controlled, retained only for the approved period and visible to authorized reviewers only.
9. Server-side gameplay validators remain effective when client integrity checks are disabled, spoofed or unavailable.
10. Provider outage, false positive, vendor removal and emergency rollback do not strand players or corrupt account/sanction state.

Testing must include clean retail devices, supported OS versions, low-end Android devices, non-supported App Attest devices, different distribution/update paths, network loss/retry, and privacy/consent review.

### 29.12 Implementation sequence and decision status

Recommended sequence:
1. Preserve server-authoritative gameplay and backend admission as the primary trust boundary.
2. Add a reproducible signed release manifest to the trusted build pipeline; protect signing keys and define release revocation.
3. Prototype Android Play Integrity and iOS App Attest as separate backend-verified, challenge-bound signals with explicit unsupported/outage behavior.
4. Establish the Windows PC compatibility and provider evaluation matrix; select no provider until coverage, privileges, costs, privacy and false-positive behavior are verified.
5. Add privacy-minimized risk evidence and human-review/appeal integration; do not create automatic global bans from a single client signal.
6. Run the acceptance matrix on real packaged clients and Linux Dedicated Server before production enforcement.

Decision status:
- Server-authoritative gameplay: existing architectural requirement from sections 22 and 28; not yet implemented in UE source.
- Signed release manifest and artifact verification: proposed; not implemented.
- Android Play Integrity: candidate; not integrated or tested.
- Apple App Attest: candidate; not integrated or tested.
- EOS Anti-Cheat: not a universal option for PSZ's target matrix; PC-only evaluation remains open.
- Steam VAC/Game Bans: separate optional integration and policy gate; not enabled or tested.
- Windows third-party anti-cheat provider: not selected.
- DLL/memory/runtime integrity monitoring: not implemented.
- Client integrity telemetry, retention and appeals: not implemented.
- UE 5.8 Windows/Android/iOS packaged builds and Linux Dedicated Server compatibility: not tested.

### 29.13 Official references

- Epic Games, Anti-Cheat Interfaces: https://dev.epicgames.com/docs/epic-online-services/trust-and-safety/anti-cheat-interfaces/anti-cheat-interfaces
  - Current platform limitation explicitly excludes Android, iOS and Linux ARM64 Anti-Cheat Client Interface; requirements and architecture must be rechecked before any integration.
- Epic Games, Anti-Cheat Integration Checklist: https://dev.epicgames.com/docs/epic-online-services/trust-and-safety/anti-cheat-interfaces/anti-cheat-integration-check-list
- Valve, Anti-Cheat and Game Bans: https://partner.steamgames.com/doc/features/anticheat
  - Steamworks integration and policy requirements; not evidence that VAC is enabled for PSZ.
- Valve, VAC Integration: https://partner.steamgames.com/doc/features/anticheat/vac_integration
- Microsoft, Sign your app for Smart App Control compliance: https://learn.microsoft.com/en-us/windows/apps/develop/smart-app-control/code-signing-for-smart-app-control
  - Publisher/artifact signing guidance; does not establish runtime process integrity.
- Google, Play Integrity API overview: https://developer.android.com/google/play/integrity/overview
- Google, Play Integrity verdicts: https://developer.android.com/google/play/integrity/verdicts
- Google, Play Integrity setup and default verdicts: https://developer.android.com/google/play/integrity/setup
- Apple, Validating apps that connect to your server: https://developer.apple.com/documentation/devicecheck/validating-apps-that-connect-to-your-server
- Apple, Establishing your app's integrity: https://developer.apple.com/documentation/devicecheck/establishing-your-app-s-integrity
- OWASP, MASVS Resilience: https://mas.owasp.org/MASVS/11-MASVS-RESILIENCE/
- OWASP, MASVS-RESILIENCE-2 Anti-Tampering: https://mas.owasp.org/MASVS/controls/MASVS-RESILIENCE-2/
- OWASP, MASVS overview and control groups: https://mas.owasp.org/MASVS/

Section status: research/design only. This section records platform capabilities, constraints and proposed controls. No client anti-cheat, integrity verifier, signed manifest, platform attestation, runtime detector, telemetry pipeline or sanction automation has been implemented or tested. All platform-specific behavior and provider terms must be revalidated against the actual release SDKs and UE 5.8 packaged builds before implementation.
