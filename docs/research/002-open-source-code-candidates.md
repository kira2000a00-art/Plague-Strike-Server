# Plague-Strike Zombie — Open-source code reconnaissance 001

**Date:** 2026-12-15
**Status:** Public-source reconnaissance; no third-party code integrated.

## Executive summary

The first public-source scan found useful candidates for UE 5.8 shooter architecture, server-side rewind, Source-style movement, inventory/equipment, EOS sessions and AI. A repository being public does not mean its code is licensed for reuse. Missing or ambiguous licenses are treated as a hard stop for copying.

## Candidate register

### 1. ArenaShooter-public — UE 5.8 multiplayer shooter
Repository: https://github.com/Nemeptune/ArenaShooter-public

README describes UE 5.8, C++, GAS, client prediction/reconciliation for weapon switching, ammo, shots and projectiles, server-authoritative damage, validated hitscan, shot-origin clamping, lag-compensated retracing and automated shot-validation tests.

**Fit:** Very high as an architecture/version reference. Its two-player arena scope is smaller than our planned game. No root LICENSE file or SPDX license was found. **Decision: study README/design only; do not copy code without permission.**

### 2. EpicGames/EOS-Getting-Started — official EOS integration sample
Repository: https://github.com/EpicGames/EOS-Getting-Started

README documents UE 5.8, EOS login (EAS/Connect), dedicated-server Sessions, separate P2P/Lobbies path, plus optional reports, sanctions, anti-cheat and voice modules.

**Fit:** Very high for our selected EOS integration. The dedicated-server Sessions path is relevant; P2P/listen-server is not our chosen topology.

**License:** MIT. Preserve notices for reused code. It is a tutorial/sample, not a drop-in plugin. Review each module against Steam-first identity, our own dedicated-server model and mobile support. Do not infer Android/iOS support for every EOS feature from the existence of this sample.

### 3. CB-Productions/SourceCharacterMovement — Project Borealis movement plugin
Repository: https://github.com/CB-Productions/SourceCharacterMovement

Contains C++ Half-Life 2-style movement: strafe bunnyhopping, accelerated back hopping, circle strafing, surfing, ramp sliding, crouch jumping and smooth crouching. README says binaries target UE 5.5 and the plugin must be recompiled for other engine versions.

**Fit:** High candidate for studying the movement feel. It is not verified on UE 5.8 or in our dedicated-server prediction model. Do not enable auto-bhop if manual skill bhop remains the design.

**License:** MIT. Preserve notice. Inspect provenance and implementation; test UE 5.8, server prediction/reconciliation and mobile input before adoption. Do not copy third-party assets/audio.

### 4. jessebr2/UE5-Cpp-Multiplayer-Combat-Sample — rewind/network code
Repository: https://github.com/jessebr2/UE5-Cpp-Multiplayer-Combat-Sample

Contains C++ examples for replication, RPCs, server authority, lag compensation/rewind, weapons, sessions and AI bots.

**Fit:** Medium-high for studying rewind history and hit validation. **License:** MIT. README says it is a code showcase, not a standalone compilable project; dependencies and assets are omitted. The inspected LagCompensationComponent depends on project-specific classes, and its request/time-validation path needs a security review before adaptation.

### 5. DanieltheDeveloper/inventory-plugin-community-version — inventory/equipment
Repository: https://github.com/DanieltheDeveloper/inventory-plugin-community-version

UE 5.5+ C++ inventory containers, stack limits, equipment slots, item data assets, item drops and server-RPC/replication support.

**License:** MIT. **Fit:** Medium; our shooter loadout/buy model may need a leaner system than a generic RPG inventory.

**Blocking issue:** InventorySystem.uplugin currently allow-lists runtime and editor modules to Win64 and Linux. Android and iOS are not included. **Decision: do not adopt as-is** for a cross-platform game. Reassess source portability and platform restrictions only with real UE 5.8 mobile builds.

### 6. K7oky/UCSourceCharacter — CS:GO movement study
Repository: https://github.com/K7oky/UCSourceCharacter

UE 5.6 C++ movement recreation with bhop, air-strafe, surf, crouch-jump, stamina and automation tests.

**Important license/provenance boundary:** the repository's MIT license explicitly excludes its ported Valve CGameMovement/CCSGameMovement algorithms and constants from the MIT grant. It identifies those parts as Valve's work and warns commercial users to assess obligations.

**Decision:** do not copy or port the Valve-derived movement implementation into our commercial game. The README may inform high-level behavioral requirements; implement our own independent movement from our own specification, without importing Valve code, constants or assets.

### 7. nbertoa/ue5-cpp-multiplayer-shooter — full C++ shooter example
Repository: https://github.com/nbertoa/ue5-cpp-multiplayer-shooter

README describes Steam sessions, hitscan/projectile/shotgun paths, server-side rewind, predicted ammo, combat component, grenades, pickups and match lifecycle.

**Fit:** High as a system-decomposition reference. No root LICENSE file or SPDX license found. **Decision: do not copy/redistribute code without permission; use README-level architecture descriptions only.**

### 8. intrxx/Multiplayer-Shooter — broad multiplayer TPS example
Repository: https://github.com/intrxx/Multiplayer-Shooter

Describes client prediction, server-side rewind, weapon types, grenades, pickups, inventory (WIP) and Steam sessions.

**Fit:** Useful architecture reference. Engine version and license still need verification. No code is approved for integration.

## AI / bots

### TacticalAIShowcase
Repository: https://github.com/murahman-dev/TacticalAIShowcase

UE 5.7 C++ example using AI Perception, Behavior Trees, EQS and World Subsystems for role-based squad behavior. Useful to study tactical coordination, but not a drop-in human-vs-zombie bot system. License must be checked before reuse.

### ShooterSam AI
Repository: https://github.com/joaogcfa/shooter-sam-ai

UE 5.6.1 companion/enemy AI sample with perception, shared controller architecture, Behavior Tree tasks and data-driven tuning. Useful for modular AI patterns; license and dedicated-server authority still need verification.

## Preliminary decisions

| System | Candidate | Decision |
|---|---|---|
| UE 5.8 shooter prediction / shot validation | ArenaShooter-public | Study only; no license found |
| EOS login / dedicated sessions | Epic EOS-Getting-Started | MIT; review and adapt module by module |
| Manual bhop / air-strafe | Project Borealis PBCharacterMovement | MIT candidate; UE 5.8 and multiplayer tests required |
| Lag compensation / rewind | Jesse Olinick sample | MIT; security review before adaptation |
| Inventory / equipment | DanieltheDeveloper plugin | MIT; current platform allow-list blocks mobile |
| CS movement target | UCSourceCharacter | Do not reuse Valve-derived implementation |
| General shooter architecture | nbertoa shooter | No license; no code copying |
| Tactical AI | TacticalAIShowcase / ShooterSam AI | Research only pending license/network review |

## Mandatory integration gates

1. Confirm repository and file-level license, copyright notices and excluded third-party material.
2. Verify exact engine version; UE 5.5/5.6/5.7 code is not assumed compatible with UE 5.8.
3. Check Win64, Android and iOS platform restrictions.
4. Audit client-to-server requests for ownership, state, range, rate, timestamp and payload validation.
5. Preserve server authority over movement, ammo, fire cadence, damage, infection, round state and equipment.
6. Isolate external dependencies behind our own interfaces where practical.
7. Record source URL, commit SHA, license, modifications and tests in a third-party notices register.
8. Require compile, automation, dedicated-server and network-impairment tests before marking code integrated.

## Next scan areas

- Replication Graph / relevancy scaling.
- UE Character Movement prediction and custom movement networking.
- Secure hitscan and projectile validation.
- Grenades, mines and deployables.
- Human/zombie bot AI and navigation.
- Steam authentication, dedicated-server registration and server browser.
- EOS Connect + Steam identity linking and mobile authentication.
- Voice, reports, sanctions and anti-cheat platform support.
- Dedicated-server orchestration and operating costs.
- Mobile input, rendering and packaging.
- Build pipeline, crash reporting, telemetry and patching.

## Verification limits

This is a public-source reconnaissance snapshot. Repository metadata and selected README, plugin descriptor, license and source files were inspected. No candidate was integrated, no UE build was run, and no mobile compatibility claim is verified by an actual build. A repository MIT license does not cover third-party assets or code explicitly excluded by that license.