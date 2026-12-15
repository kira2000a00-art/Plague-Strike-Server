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
