# Plague-Strike Zombie — Open-source code reconnaissance 002: hit registration, recoil and movement

**Date:** 2026-12-15
**Status:** Source inspection completed for selected repositories; no code integrated.

## Key result

Found one especially valuable UE 5.8 research project measuring lag-compensation fairness under dedicated-server conditions (HitregLab), plus an MIT-licensed tactical-FPS C++ slice (radiant_slice) with counter-strafe and recoil examples. Both require careful limits: HitregLab has no LICENSE file, and radiant_slice explicitly documents that its rewind is not connected to hit validation and its RPC validation function accepts every request.

## Candidate 1 — HamoodiM/HitregLab

Repository: https://github.com/HamoodiM/HitregLab

README identifies UE 5.8, C++, dedicated-server measurements with two clients, 16 automation tests, data-driven weapons, client-predicted firing, server-side rewind, and a Shot Autopsy tool that records a server verdict/reason for each shot.

Most valuable research contribution: it measures the trade-off in favour-the-shooter rewind. Its documented test sweep reports behind-cover hit outcomes at different RTTs and compares a standard rewind cap with a cover-aware rule. It also reports per-shot server trace cost, clock-sync error and kill-cam recording rate. These are author-reported results, not independently reproduced by us.

**Fit:** Extremely high for designing our hit-registration experiments and deciding lag-compensation policy. It is not proof that its implementation is secure or suitable to ship.

**License:** GitHub metadata returned no SPDX license and no root LICENSE file was found. **Do not copy or redistribute code.** We can study public documentation and use its measurement ideas to write our own tests.

## Candidate 2 — apollo-2006/radiant_slice

Repository: https://github.com/apollo-2006/radiant_slice

Contains UE5 C++ examples for counter-strafe movement (custom UCharacterMovementComponent::CalcVelocity), recoil pattern/recovery, weapon fire cadence/spread, a lag-history component and server-side ability handling. Includes a Python recoil model outside the engine.

**License:** MIT. Preserve the notice if any code is reused.

**Useful pieces:**
- Counter-strafe friction is selected inside movement simulation rather than changed from TickComponent. This is a useful implementation pattern to evaluate for predictable client/server movement.
- Recoil is represented as a fixed per-shot pattern with time-based recovery and a separate spread model. This can inform our own weapon data model, but its numerical pattern is not automatically appropriate for our weapons.
- The README openly identifies what is incomplete, which makes the limitations inspectable.

**Critical security/functional limitations found in source:**
- `Server_ConfirmHit_Validate(...)` returns `true` unconditionally.
- `Server_ConfirmHit_Implementation(...)` applies damage directly to the client-reported Target.
- README explicitly says the rewind history/interpolation is not wired into hit validation.
- No CI engine build; no .uproject; README calls it a barebones slice.

**Decision:** MIT code may be considered for selective adaptation of counter-strafe/recoil patterns only after review and UE 5.8 compile/testing. Do not reuse its current hit-registration path. Do not describe its lag compensation as a working secure implementation.

## Candidate 3 — YheChen/FPS

Repository: https://github.com/YheChen/FPS

Custom C++23 engine, not Unreal Engine. README describes a 60 Hz authoritative server, same movement simulation code on client/server, input prediction/reconciliation, snapshot interpolation, bounded rewind, validated binary protocol, bots using ordinary input commands, replay tests and packet impairment simulation.

**Fit:** Not a UE code drop-in. High value as a conceptual reference for deterministic simulation boundaries, bounded input protocol, testable bot decisions, replay/determinism tests and server/client separation.

**License:** No root LICENSE file or SPDX license found in the inspected repository. Do not copy code.

## Candidate 4 — marcohenning/ue5-server-side-rewind

Repository: https://github.com/marcohenning/ue5-server-side-rewind

Small UE C++ demo implementing per-frame hitbox snapshots, historical snapshot lookup, rewind, line trace and restore. README says UE 5.3.2.

**License:** MIT. Preserve notice if reused.

**Fit:** Low-to-medium as a compact teaching reference. Engine version is old relative to UE 5.8 and the demo is narrow. Do not use it as the final production lag-compensation design without modernizing, auditing and testing.

## Candidate 5 — Baloouis/Blaster

Repository: https://github.com/Baloouis/Blaster

README describes a UE5 C++ shooter with weapon types, grenades, pickups, multiple modes, Steam sessions, client prediction, cheat mitigation and server-side rewind. It identifies UE 5.4 and lists third-party content packs.

**License:** No root LICENSE file found. **Do not copy or redistribute code.** UE 5.4 is not assumed compatible with UE 5.8. Its README is a useful feature checklist only.

## Engineering conclusions for our project

1. Build our own shot-verdict telemetry (accepted/rejected + explicit reason codes) from the start. This is more useful for debugging and anti-cheat than a hit marker alone.
2. Treat rewind policy as a fairness decision, not simply 'more rewind is better'. Define maximum rewind, clock trust, monotonicity, per-player bounds, cover interaction and high-ping behavior; measure outcomes for shooter and victim.
3. Never accept client-reported target/damage as authoritative. Client may predict visual feedback, but server validates weapon state, fire cadence, origin, direction/spread, timestamp bounds and re-traces against server-controlled history before applying damage.
4. Keep recoil/spread as separate deterministic weapon parameters. Recoil is a learnable pattern; spread is a probabilistic accuracy model. Test frame-rate independence and server/client consistency.
5. Counter-strafe and air movement must be implemented in a movement path that participates in Unreal's prediction/replay model. A local-only Tick adjustment is not acceptable.
6. Add reproducible tests for 0/50/100/150/200+ ms RTT, jitter and packet loss, plus behind-cover scenarios. The exact acceptance thresholds remain undecided until playtests.

## Reuse status

| Candidate | License | UE version | Use decision |
|---|---|---|---|
| HitregLab | No license found | 5.8 | Study measurements only; no code copying |
| radiant_slice | MIT | UE5 unspecified exact minor | Selective movement/recoil study; reject current hit path |
| YheChen/FPS | No license found | Not Unreal | Concepts/test-design only |
| ue5-server-side-rewind | MIT | 5.3.2 | Teaching reference only; modernize if needed |
| Baloouis/Blaster | No license found | 5.4 | Feature checklist only; no code copying |

## Verification limits

Repository README and selected source/license files were inspected. No code was imported into Plague-Strike Zombie. No UE 5.8 build, dedicated-server runtime test or mobile build was run. Author-reported benchmarks have not been reproduced independently.