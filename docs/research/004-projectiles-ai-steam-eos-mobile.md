# Research 004 — Projectiles, AI, Steam/EOS and mobile constraints

**Date:** 2026-12-15  
**Scope:** another source-code and official-documentation pass for Plague-Strike Zombie. This is research only; no external code has been integrated into the game.

## Executive decisions

1. **Best new gameplay-code candidate: `Other-Now/ue5-arena` (MIT).** Study its server-owned firing, projectile launch-state replication, projectile pooling, timer-driven bot and automation-test structure. Do not import it yet: the project targets UE 5.5 and explicitly says it has not been compiled or run. Porting to UE 5.8 and runtime/network tests are mandatory.
2. **Steam OSSv2 candidate: `PoFigGames/OnlineServicesSteam` (MIT for the studio-authored plugin code only).** It targets UE 5.8.3 and implements Steam OSSv2 interfaces plus Steam Datagram Relay transport, but it is pre-release 0.9, only lists Win64/Mac/Linux, does not implement `ISessions`, and lists dedicated-server relay hosting as not yet verified. It is not a cross-platform PC/Android/iOS transport and is not selected for our common transport.
3. **EOS/EAC:** Epic's UE 5.8 EOS sample is a useful reference for dedicated-server login/session lifecycle and the PC EAC integration. The EAC plugin descriptor allow-lists Linux/Mac/Win64; Epic's EOS documentation explicitly excludes Android and iOS from Anti-Cheat support. EAC cannot be our sole cross-platform anti-cheat.
4. **AI:** `JustABeta-code/SoulsLikeAI` is a UE 5.8 C++ perception reference (sight/hearing, team affiliation, state transitions), but no repository license was found and its README marks most higher-level systems as planned/in progress. No code copying. `Staraven/Apocalypse` is UE 5.4 and contains zombie wave AI, but its `LICENCE.md` only summarizes the Synty asset-pack EULA; it does not grant a license to the game's C++ source. No code copying.
5. **Grenades/mines:** no complete, clearly licensed, UE 5.8-compatible replicated grenade + fuse + radial damage + deployable mine implementation has been cleared in this pass. The new arena sample is a straight-line projectile, not a grenade or mine system. Continue searching; do not treat projectile code as a ready grenade solution.

## 1. Server-authoritative projectile and bot sample

Repository: https://github.com/Other-Now/ue5-arena  
License: MIT (repository metadata and LICENSE).  
Engine association: UE 5.5.  
Status stated by author: source complete, but not compiled or run; measurements remain TBD.  
Repository was inspected at source level, including weapon, projectile, projectile pool, AI controller, rules, tests and project descriptor.

### Useful source patterns

- `UArenaWeaponComponent`: client requests fire; server validates origin/direction, rechecks cooldown and ammo using server time, then spawns/launches. Ammo and reload state replicate owner-only.
- `ArenaRules::IsFireRequestPlausible`: rejects NaN, non-normalized direction and a muzzle origin too far from the server's pawn position. This is a useful starting pattern, not a complete anti-cheat system.
- `AArenaProjectile`: server owns collision verdict and damage; clients simulate projectile visuals from a replicated launch-state struct. Sequence changes make repeated pooled launches replicate even when launch parameters are identical.
- `UArenaProjectilePool`: world subsystem with prewarming and a spawn/destroy A/B switch. It deliberately hides the mesh rather than hiding the actor so the inactive state remains network relevant.
- `AArenaAIController`: simple idle/chase/attack state machine, nav-mesh movement and staggered timer-based thinking rather than full decision logic every frame.
- Four Unreal automation tests are listed: damage, cooldown, fire validation and quantization.

### Limitations / mandatory audit

- UE 5.5, not UE 5.8; no UE build or runtime proof.
- The README explicitly says no lag compensation yet; server checks hits against current server positions.
- Projectile is a straight-line projectile. No grenade arc, fuse, bounce, radial falloff, smoke volume, freeze effect, mine placement/arming/triggering or shield sphere.
- Bot targeting scans all arena characters and picks the nearest visible target; it has no team/faction filter in the inspected controller. Our AI must never target same-team players and must follow server-owned team/mode state.
- The test source exists, but tests have not been run by this research pass.
- The sample's fire request is a useful narrow validation pattern. It does not establish that our complete RPC surface, inventory, equipment, team rules or movement are secure.

**Adoption status:** approved as a code-study candidate; no source copied; no code integrated; UE 5.8 compile/runtime/mobile/dedicated-server tests pending.

## 2. Steam OSSv2 / Steam Datagram Relay

Repository: https://github.com/PoFigGames/OnlineServicesSteam  
License: custom-scoped MIT. It covers only source authored by PoFig Games Studio; Steamworks SDK and Unreal Engine are expressly excluded.  
Engine: UE 5.8, author reports build/run against 5.8.3.  
Plugin status: 0.9 pre-release.

### What it contains

- OSSv2 implementations for Steam auth, lobbies, presence, social, user info, achievements, stats, leaderboards, cloud user files and privileges.
- A Steam net driver / socket subsystem based on Steam Networking Sockets or Steam Networking Messages.
- Steam Datagram Relay support, Steam auth-ticket handshake and dedicated-server anonymous login path.
- A fallback to Unreal's IP net driver is documented.

### Reasons not to adopt as the universal game transport

- Plugin descriptor explicitly allow-lists only Win64, Mac and Linux; Android and iOS are not listed.
- `ISessions` is deliberately not implemented; the plugin models Steam matchmaking through `ILobbies`.
- The changelog explicitly says live two-machine Steam testing is not complete. In particular, dedicated-server hosting over relay is listed as not yet verified.
- API is not stable before 1.0.
- Steamworks SDK must be obtained separately under Valve's own agreement; it is not included in the MIT license.
- Steam relay transport is therefore only a possible future PC-specific option, not the shared transport for Windows + Android + iOS.

**Adoption status:** keep on the PC integration research shortlist only. Do not replace the project's cross-platform IP/UDP baseline with it.

## 3. EOS and Easy Anti-Cheat

Official Epic sample:
https://github.com/EpicGames/EOS-Getting-Started

The sample README states UE 5.8 and MIT licensing. It contains dedicated-server Sessions, EOS login/Connect, player reports, sanctions, and an EOSAntiCheat plugin. The EAC plugin README documents a dedicated-server topology and a separate P2P topology. The plugin's own descriptor lists only Linux, Mac and Win64.

Official EOS Anti-Cheat documentation:
https://dev.epicgames.com/docs/epic-online-services/trust-and-safety/anti-cheat-interfaces/anti-cheat-interfaces

Epic states Anti-Cheat does not support Android or iOS. Therefore:
- PC may evaluate EAC as one protection layer, subject to product/platform and distribution checks.
- Mobile requires server-side validation, authoritative simulation, rate/sequence checks, telemetry and detection that do not depend on EAC.
- Cross-platform fairness requires the same server-side gameplay rules regardless of client platform.
- Do not advertise "EAC protects all platforms" or mark EAC as implemented.

**Adoption status:** EOS sample remains the primary integration reference. EAC is a PC-only candidate, not a universal solution. No EOS code integrated.

## 4. AI source candidates

### `JustABeta-code/SoulsLikeAI`

Repository: https://github.com/JustABeta-code/SoulsLikeAI  
Engine: UE 5.8.  
License: no repository LICENSE found in the inspected tree; no copying approved.

Inspected source includes:
- C++ `AAIController` and `UAIPerceptionComponent` setup.
- Sight and hearing senses with configurable ranges/ages.
- Generic team ID and enemy/friendly affiliation filtering.
- Combat/search state transitions and visual logging.

The README describes perception as in progress and Behavior Tree, squad coordination, EQS spacing and GOAP as planned. This is not a complete zombie AI framework. High-level design study only until a usable license is supplied.

### `Staraven/Apocalypse`

Repository: https://github.com/Staraven/Apocalypse  
Engine: UE 5.4.  
The project contains zombie character/controller, target-check service, attack task, wave manager and spawn-point code. However, its `LICENCE.md` is a summary of the Synty Polygon Apocalypse asset-pack EULA, not a license granting rights to the game's C++ source. Treat the game code as unlicensed unless the author provides explicit permission. Do not copy its source or assets.

## 5. Implications for Plague-Strike Zombie

- Keep the standard authoritative UE replication/IP transport as the cross-platform baseline until a UE 5.8 PC/Android/iOS transport matrix proves otherwise.
- Keep Steam identity, Steam server discovery and Steam transport as separable concerns. Steam-only services must not be a dependency of mobile gameplay.
- Use the Other-Now sample as a focused reference for projectile launch-state replication, pooling, server fire validation and test structure after UE 5.8 port review.
- Build grenades as a distinct authoritative gameplay family: server-owned launch/fuse/state; replicated state transitions; server-only collision/detonation; server-only radial damage/status effects; bounded deployment/arming/ownership rules for mines. This is an architectural requirement, not an implementation claim.
- Build bot targeting on explicit team/faction interfaces shared by humans and AI. Zombies remain player-controlled opposing team members in the core mode; AI bots are a later extension, not a replacement for the zombie player team.
- Anti-cheat must be layered: platform client protection where supported, plus server validation and telemetry on every platform.

## Verification ledger

| Item | Status |
|---|---|
| GitHub repository metadata, licenses and source files inspected | Done for the candidates listed above |
| UE 5.8 compile of Other-Now sample | Not done |
| UE 5.8 compile of Steam OSSv2 plugin in our project | Not done |
| Live Steam multi-machine / dedicated-server relay test | Not done; plugin changelog also lists it as unverified |
| Android/iOS build or device test | Not done |
| EOS/EAC product configuration or runtime test | Not done |
| Grenade/mine implementation found and cleared | Not yet |
| Code integrated into Plague-Strike Zombie | None in this research batch |
| CI run for this document-only commit | Not yet |

This document is a research register entry in the existing `Plague-Strike-Server` repository. It is not evidence that the Unreal game project has been changed.
