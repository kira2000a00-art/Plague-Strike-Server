# Plague-Strike Zombie — Research Record 001: UE networking foundation

**Date:** 2026-12-15  
**Status:** Research reviewed; implementation decisions are provisional until validated in the exact UE 5.8 project build.  
**Scope:** Dedicated-server tactical shooter, PC + Android + iOS, server-authoritative gameplay.

## Executive decision

1. Keep Unreal's generic replication system as the initial baseline. Do not enable Iris globally merely because it exists.
2. Design gameplay/network code so the replication backend can be evaluated later without rewriting game rules.
3. Treat Iris as a measured candidate, not a committed dependency: Epic's UE 5.8 documentation describes it as opt-in and documents configuration/API changes.
4. Add network impairment testing to the project's acceptance criteria before multiplayer gameplay is considered verified.
5. Keep authoritative gameplay state on the dedicated server. Clients submit bounded intent; server validates and simulates the result.

## Findings and implications

### A. Iris is available in the UE 5.8 documentation, but opt-in

Epic's UE 5.8 Iris introduction describes Iris as an opt-in replication system alongside the existing system. It documents setup through the Iris plugin, module support, target configuration, and runtime/configuration selection. It also describes filtering, prioritization, replication state, and parallel work as design capabilities.

**Project implication:** do not enable Iris by default in the project skeleton yet. Keep a generic-replication baseline and create a later comparison build. The decision must be based on our real actor mix, player count, server CPU, bandwidth, and correctness tests. Documentation claims about scalability are not a measured performance result for Plague-Strike Zombie.

Source: https://dev.epicgames.com/documentation/unreal-engine/introduction-to-iris-in-unreal-engine

### B. Replication is selective; visual effects are not automatically synchronized

Epic's networking overview explains that actor replication, movement, properties, RPCs, components, and subobjects have distinct rules. Many presentation elements (meshes, animation blueprints, particles, sound emitters and physics objects) are not automatically replicated as complete visual outcomes.

**Project implication:** define gameplay state and presentation separately:
- Server replicates authoritative outcomes: health, team, infection state, weapon state, confirmed hit/damage, objective state, and relevant movement.
- Clients render local cosmetic effects from validated replicated state or appropriate transient events.
- Do not multicast every cosmetic effect by default.
- Do not assume that setting an Actor to replicate automatically synchronizes its entire visual behavior.

Source: https://dev.epicgames.com/documentation/en-us/unreal-engine/networking-overview-for-unreal-engine

**Version note:** the cited overview currently resolves to UE 5.9 documentation. It is useful as an Epic networking design reference, but exact UE 5.8 API/configuration details must be checked against the installed 5.8 engine before implementation.

### C. RPC traffic requires deliberate limits

Epic's networking overview advises minimizing RPCs and multicast use, preferring replicated state/RepNotify where suitable, and rate-limiting reliable RPCs triggered by player input to avoid reliable queue overflow.

**Project implication:** our network registry must specify for every RPC: caller/owner, direction, reliability, server validation, allowed frequency, payload bounds, and expected response. High-frequency input should not be implemented as an unbounded stream of reliable RPCs. Server-side rate limiting is mandatory for client-originated actions.

Source: https://dev.epicgames.com/documentation/en-us/unreal-engine/networking-overview-for-unreal-engine

**Version note:** this page is UE 5.9 in the current documentation index; verify API details against UE 5.8.

### D. Dormancy is a useful optimization for static or infrequently changing actors

Epic's Actor Network Dormancy documentation describes dormancy as excluding dormant actors from the per-connection gathered actor list during replication consideration. It identifies dormancy as a potentially significant server CPU optimization when many replicated actors rarely change.

**Project implication:** evaluate dormancy for static map objects and infrequently changing replicated actors (for example, inactive objectives or placed equipment), but not for fast-moving players, active projectiles, or objects whose state changes continuously. Wake actors correctly before authoritative state changes and test wake/flush behavior.

Source: https://dev.epicgames.com/documentation/unreal-engine/actor-network-dormancy-in-unreal-engine

**Version note:** this page currently resolves to UE 5.9 documentation; confirm UE 5.8 behavior and APIs before adopting code.

### E. Network impairment testing must be part of acceptance, not an afterthought

Epic's Network Emulation documentation describes simulating latency, jitter, packet loss, duplication, and packet ordering. Its recommendations include testing severe conditions such as 500 ms round-trip ping and 10% packet loss or higher to expose issues hidden by ideal LAN tests.

**Project implication:** once a runnable UE project exists, create repeatable test profiles:
- clean baseline;
- moderate latency and jitter;
- severe latency (including 500 ms RTT);
- packet loss (including at least 10%);
- packet duplication/reordering where supported.

Run gameplay acceptance tests for shooting, hit confirmation, movement, infection transitions, grenades, round state, reconnects, and server authority under impairment. These are test scenarios, not claims that our game already passes them.

Source: https://dev.epicgames.com/documentation/en-us/unreal-engine/using-network-emulation-in-unreal-engine

**Version note:** the current page resolves to UE 5.9. Confirm the exact UI and configuration names in UE 5.8 before writing project config.

## Decisions: adopted vs not adopted

| Item | Status | Reason |
|---|---|---|
| Dedicated-server authority | Existing project direction; retain | Fits competitive fairness and server-owned game state |
| Generic replication as initial baseline | Provisional recommendation | Default baseline; easiest comparison point |
| Iris | Evaluate later; do not enable yet | Opt-in and requires exact-version/performance validation |
| RPC registry and rate limits | Adopt as architecture requirement | Prevents unbounded client-driven server work |
| Separate gameplay state from cosmetics | Adopt as architecture requirement | Avoids unnecessary replication and multicast traffic |
| Dormancy | Candidate optimization | Use only for suitable infrequently changing actors |
| Network impairment test matrix | Adopt as future acceptance requirement | Ideal LAN tests are insufficient |
| Specific production tick rates, bandwidth budgets, player caps | Not decided | Must be measured in our actual game and target hardware |

## Next research / implementation tasks

1. Expand the network registry into a per-feature replication plan for movement, firing, hit confirmation, health, infection, weapons, grenades, mines, round state, and objectives.
2. Research UE 5.8 Character Movement networking and determine which movement behavior can safely use the built-in Character Movement Component versus custom server-validated movement.
3. Research lag compensation / server-side rewind for hitscan weapons; do not implement client-authoritative damage.
4. Define a measurable generic-replication vs Iris test plan before selecting a replication backend.
5. When a PC and UE 5.8 installation are available, verify all version-sensitive settings and run dedicated-server/network-emulation tests.

## Verification limits

This record is a documentation-based architecture review. No UE project was compiled, no dedicated server was launched, and no performance benchmark was run. Do not mark any of the above as implemented or runtime-tested until those steps occur.
