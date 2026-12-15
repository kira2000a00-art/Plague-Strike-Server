# Research 011 — Competitive Network Quality, Regional Selection and Lag Compensation

**Date:** 2026-12-15  
**Project:** Plague-Strike Zombie  
**Status:** Research and design only. No UE gameplay/network code, provider integration, region deployment or latency benchmark has been implemented or executed.

## 1. Objective and scope

PSZ is a fast tactical shooter with server-authoritative combat and intended skill movement (manual bhop, air-strafing and long-jump). Network quality is therefore a gameplay and fairness requirement. The design must keep the server authoritative while preventing ordinary latency, jitter and packet loss from making movement and hit registration unpredictable.

This audit covers regional quality measurement, party-aware region selection, replication budgets, server simulation cadence, bounded server-side rewind as a candidate, reconnect behavior, telemetry and acceptance tests.

It deliberately does **not** select a production tick rate, maximum ping, rewind window, packet rate, region list, match capacity or bandwidth budget. Those require UE 5.8 prototypes and measurements with the actual game.

## 2. Evidence and version boundaries

### UE 5.8 evidence

Epic's UE 5.8 API reference for `UNetDriver::ServerReplicateActors` states that the server replicates relevant actors to connections, processes clients subject to `Engine.NetClientTicksPerSecond`, and attempts replication until a connection becomes saturated. It discusses relevancy checks and upstream bandwidth saturation. This is direct UE 5.8 API documentation; it does not mean PSZ has tuned or tested these systems.

### General Unreal guidance surfaced as UE 5.9

Epic's current replication performance guide recommends removing unnecessary replicated actors first, then tuning update frequency, dormancy and relevancy, and avoiding unnecessary replicated properties. It also describes quantized network types such as `FVector_NetQuantize`. This is useful general guidance, but exact APIs and behavior must be checked against the pinned UE 5.8 source before implementation.

Epic's Network Emulation and Network Profiler pages also surfaced as UE 5.9. They are references for test methodology, not proof that the same setup has been validated in UE 5.8.

### Steamworks evidence

Valve documents Steam Datagram Relay (SDR) region ping measurement, dedicated-server routing, hosted-server tickets and the Game Coordinator SDK. Valve also explicitly warns that non-Steam/cross-platform SDR availability is not guaranteed and may require partner discussion and approval. Therefore SDR is a candidate, not a universal dependency for Windows, Android and iOS.

## 3. Region selection and party-aware matchmaking

A region should be selected from measured network quality to actual candidate hosting locations, not guessed from a player's country or geographic distance.

Proposed flow:

1. Client gathers fresh ping-location/data-center measurements through the selected transport where supported.
2. Client sends a bounded, authenticated measurement summary to the PSZ matchmaker. The report is input, not trusted proof; validate shape, freshness, account/session binding and plausible ranges.
3. Matchmaker compares eligible regions using party-member measurements plus server health, capacity and queue time.
4. Match is allocated; admission is bound to the exact match/server as specified in the existing backend design.
5. After connection, client/server record actual connection quality and compare it with pre-match estimates.

For Steam SDR, Valve documents that clients can measure ping to data centers and pass those measurements to the game coordinator for assignment decisions. `ISteamNetworkingUtils` exposes ping-location functions to estimate round-trip latency between two locations using the Valve relay network. The estimate is most representative when traffic actually uses that relay route; direct IP routing may differ.

For parties, do not optimize only for the leader or the lowest single ping. Candidate region scoring should consider:
- median party latency;
- worst-member latency or a bounded high percentile;
- jitter and packet-loss observations where available;
- server health/capacity and queue time;
- route type (direct, relay or another transport).

The weights are not selected. Tune them using real telemetry. If no region meets the eventual quality policy, either widen the search with an explicit warning/consent rule or keep the party queued. Do not silently describe a poor route as good.

Do not expose player IP addresses or raw network-location identifiers to other players. Retain only the aggregate measurements required for matchmaking and operations.

## 4. Steam SDR constraints and PSZ implications

Valve's SDR documentation establishes:
- Dedicated servers should be hosted in data centers known to the SDR network for optimal relayed routing. A server outside a known data center can produce a slower relayed route for some players.
- A ticket-based dedicated-server flow uses a time-limited `SteamDatagramRelayAuthTicket` authorizing a particular client to connect to a particular server.
- Clients can measure ping to data centers; the game coordinator can use this to assign a server region.
- The Game Coordinator SDK includes functions for dedicated-server tickets and ping calculations between ping-location objects.
- Non-Steam clients require additional services. Valve warns that cross-platform relay access is not guaranteed and may not be available to every partner/game.

Consequences:
- SDR must remain conditional, not a hard dependency for the cross-platform release.
- Do not promise Android/iOS relay access until Valve confirms eligibility and the end-to-end path is tested.
- Preserve a separately tested transport path for platforms where SDR is unavailable.
- Do not assume a cloud region is automatically an SDR-known data center; obtain provider/Valve confirmation.
- Keep coordinator signing keys and ticket issuance in the trusted backend boundary. Never embed the coordinator's private signing key in a client.

## 5. Replication budget and priority policy

The server has finite CPU, packet-processing time and upstream bandwidth. PSZ should budget replication by gameplay importance, not replicate every actor/property at the same frequency.

Proposed priority classes (not an Unreal built-in configuration):

| Class | Examples | Policy intent |
|---|---|---|
| Critical combat state | authoritative player transforms, alive/dead state, weapon/action state required for combat | Highest practical priority; must not starve behind cosmetics |
| Immediate gameplay events | shot outcome, damage, infection transition, objective state, grenade detonation | Reliable or explicitly recoverable semantics according to event type; deduplicate transitions |
| Nearby relevant actors | visible players/infected, projectiles, interactive equipment | Relevancy-aware updates based on motion and gameplay significance |
| Match-wide state | round phase, score, timer, team objective | Lower-frequency state with reliable recovery |
| Cosmetic state | nonessential animation detail and optional effects | Lower priority; may be reduced under pressure |
| Diagnostics | debug labels, verbose telemetry | Must not consume production combat bandwidth |

Implementation principles:
- Do not replicate actors a client does not need.
- Use relevancy and dormancy where gameplay correctness permits.
- Derive values from already replicated state instead of duplicating them.
- Quantize data where precision loss is acceptable.
- Avoid repeated strings and large dynamic payloads in high-frequency RPCs.
- Separate essential state from cosmetic presentation.
- Profile per-actor, per-property and per-RPC traffic before changing rates.
- Treat connection saturation as a measurable degradation state; more bandwidth or a higher tick rate does not automatically fix CPU-bound replication.

## 6. Simulation cadence and tick-rate decision

A competitive shooter needs stable authoritative simulation and predictable replication cadence. A nominal server tick rate alone does not define fairness or actual network update frequency.

Measure separately:
- authoritative simulation frequency and frame-time variance;
- replication/update cadence per connection;
- server CPU time per match and per connected player;
- packet send/receive rate and bytes per second;
- queueing delay and connection saturation;
- hit-validation/rewind processing cost;
- behavior during peak actor, projectile and effect counts.

Do not copy another game's tick rate or choose a number from marketing comparisons. Benchmark multiple candidate rates with representative PSZ maps, weapon fire rates, movement, infected counts, grenades/mines and target match size. Record server cost and client-perceived responsiveness.

If the server cannot sustain its configured simulation cadence under peak load, it must stop accepting new allocations or mark itself degraded. Match completion/abort behavior and result persistence must be deterministic.

## 7. Server-authoritative hit registration and bounded rewind

For a fast shooter, ordinary replication means a shooter may aim at a target position that is already old by the time the fire command reaches the server. Server-side rewind/lag compensation is a candidate to reduce this discrepancy, but it introduces fairness and abuse risks.

Proposed model:
1. Client sends a fire intent with a bounded input sequence and only the timing context required by the server. Client does not send an authoritative hit result, damage amount or target health.
2. Server validates connection/actor ownership, alive/match state, weapon ownership, ammo, cadence, reload state, allowed aim representation, muzzle origin and checks from the existing RPC security audit.
3. Server derives authoritative shot timing from server-observed timing and validated command history. Client wall-clock time is not a trusted clock and cannot request arbitrary rewind.
4. If rewind is enabled, server evaluates eligible historical target hitboxes from a bounded server-maintained history and performs authoritative trace, penetration and damage calculation.
5. Server records the chosen validation time, rewind amount, weapon, relevant target state and result in privacy-minimized diagnostics.
6. Server clamps or rejects stale, future, out-of-order and implausible commands.

Fairness constraints:
- Strict maximum rewind history/window, selected by testing; never expand it without bound based on a player's ping.
- High latency must not grant unlimited advantage over low-latency opponents.
- One consistent policy applies to all players in a match.
- Server accounts for frame time and packet arrival order.
- Historical hitboxes/transforms are server-owned, never client-supplied.
- Intended manual bhop, air-strafing and long-jump must remain represented in movement history and validation; do not disable skill movement to simplify hit registration.
- Penetration, armor, team rules and weapon-specific damage remain server-owned.
- Test hitscan and future projectile weapons separately; a hitscan rewind policy must not be copied blindly to simulated projectiles.

No lag-compensation plugin or Marketplace asset is selected. A third-party listing is not a substitute for source review, UE 5.8 compatibility verification, security review and project-specific testing.

## 8. Packet loss, jitter, reordering and recovery

The protocol must distinguish transient transport impairment from malicious behavior.

Required behavior:
- High-frequency movement/input updates may be unreliable and superseded by newer state; discrete gameplay actions need explicit sequence/idempotency semantics.
- Critical transitions must be recoverable from authoritative replicated state after packet loss or reconnect.
- Duplicate/reordered fire, reload, purchase, objective and item-use commands must not create duplicate effects.
- Prediction/correction must preserve intended movement without granting client authority over final position or velocity.
- Packet loss must not duplicate damage, ammo consumption or inventory grants.
- Reconnect must reauthenticate the player and restore only server-authoritative match state; it must not create a second pawn or duplicate reservation.
- Severe quality degradation must produce a clear UI state and deterministic disconnect/reconnect policy. Client complaints must not silently rewrite combat results.

## 9. Telemetry and player-facing quality

Candidate per-connection measurements:
- round-trip latency and sample freshness;
- jitter/variance;
- packet loss/recovery indicators where exposed by the transport;
- inbound/outbound bytes and packets per second;
- server frame time and replication saturation;
- selected region and route type, without exposing other players' network identifiers;
- reconnect count and categorized disconnect reason.

Aggregate by match, region, server build and client build. Restrict access, define retention under the privacy policy and minimize identifiers. A single high-ping sample is not evidence of cheating and must not trigger an automatic global sanction.

Player UI may show stable/unstable/severe connection status only after thresholds are validated. If numeric ping is shown, label it as an observed or estimated round-trip measurement, not a guarantee of hit-registration quality.

## 10. Benchmark and acceptance matrix

Before production values are selected, test:
- target match size and a larger stress configuration;
- representative Biohazard maps and dense combat scenes;
- human/infected movement, bhop, air-strafing, long-jump, weapon fire, penetration, grenades, mines and objectives;
- Windows clients + Linux Dedicated Server first, then Android/iOS when builds exist;
- candidate hosting regions and real direct/relay paths;
- clean network, added latency, variable latency/jitter, packet loss, reordering, duplication, bandwidth restriction and brief disconnect/reconnect;
- low-end supported devices and high-refresh PC clients;
- CPU saturation and bandwidth saturation independently.

Measure:
1. server frame-time distribution and missed simulation steps;
2. replication CPU time and bytes/packets per connection;
3. latency/jitter/loss distribution by region and ISP where privacy policy permits;
4. shot registration against controlled moving targets;
5. false-hit/missed-hit behavior under impairment;
6. movement correction frequency and magnitude;
7. recovery time after temporary loss;
8. resource cost per match/player on the selected hosting provider.

Acceptance criteria must be numerical and versioned once baseline measurements exist. Until then, do not publish invented ping limits, tick rates, rewind windows or bandwidth guarantees.

## 11. Current implementation status

The backend repository inspected in the preceding audit contains Node.js/PostgreSQL backend code, not the Unreal game project. No UE Dedicated Server binary, replication code, hit-registration implementation or live hosting integration was available for testing.

- Regional measurement/match selection: proposal only; no live integration.
- Steam SDR ping-location use: documented provider capability; not integrated/tested for PSZ.
- Cross-platform SDR eligibility: unresolved; partner confirmation required.
- Replication priorities/budgets: proposed; no UE profiling performed.
- Server tick rate: deliberately unselected.
- Server rewind/lag compensation: candidate only; no UE implementation/validation.
- Network-quality telemetry/UI: not implemented.
- Packet impairment/reconnect matrix: not executed.
- UE 5.8 Windows/Android/iOS clients and Linux Dedicated Server: not built/tested.

## 12. Implementation order and decision gates

1. Build a minimal UE 5.8 Windows client + Linux Dedicated Server prototype and verify the actual transport.
2. Instrument server frame time, replication bandwidth, per-connection latency and packet impairment before tuning.
3. Create a repeatable test harness for latency, jitter, loss, reordering, duplication and reconnect.
4. Prototype server-authoritative fire validation without rewind first; establish a deterministic baseline.
5. Add bounded server rewind only if controlled tests demonstrate a material hit-registration problem; then test abuse limits and fairness.
6. Benchmark simulation/replication rates and match sizes on intended hosting hardware.
7. Integrate SDR region measurements only after Steam path and partner eligibility are verified; preserve a tested non-SDR path.
8. Freeze production thresholds only after representative playtests and performance tests across target platforms.

## 13. Official references reviewed

- Epic Games — UE 5.8 API, `UNetDriver::ServerReplicateActors`: https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/Engine/UNetDriver/ServerReplicateActors?application_version=5.8  
  Version-specific reference for actor replication, relevancy, client tick throttling and connection saturation.
- Epic Games — Performance and Bandwidth Tips (page surfaced as UE 5.9): https://dev.epicgames.com/documentation/unreal-engine/performance-and-bandwidth-tips-for-unreal-engine  
  General optimization guidance; verify exact APIs/behavior against pinned UE 5.8.
- Epic Games — Network Emulation (page surfaced as UE 5.9): https://dev.epicgames.com/documentation/en-us/unreal-engine/using-network-emulation-in-unreal-engine  
  General methodology for simulating latency and packet loss; UE 5.8 setup must be verified locally.
- Epic Games — Network Profiler (page surfaced as UE 5.9): https://dev.epicgames.com/documentation/en-us/unreal-engine/using-the-network-profiler-in-unreal-engine  
  General profiling guidance; not evidence of a PSZ capture or UE 5.8 test.
- Valve — Steam Datagram Relay: https://partner.steamgames.com/doc/features/multiplayer/steamdatagramrelay  
  Dedicated-server relay requirements, region measurement, ticket flow and non-Steam limitations.
- Valve — ISteamNetworkingUtils: https://partner.steamgames.com/doc/api/ISteamNetworkingUtils  
  Ping-location and data-center measurement APIs.

**Conclusion:** This document is research/design only. No tick rate, ping threshold, rewind window, hosting region, SDR integration, lag-compensation implementation or production network-quality SLO has been selected or tested.
