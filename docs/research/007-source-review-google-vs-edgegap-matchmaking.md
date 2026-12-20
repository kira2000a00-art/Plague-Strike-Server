# Research 007 — Source-level review: Google Global Multiplayer Demo vs Edgegap Lyra UE 5.8

**Date:** 2026-12-15
**Status:** source files inspected; no code copied into Plague-Strike-Zombie; no UE build performed
**Purpose:** identify reusable implementation, licensing conditions, hidden assumptions, security gaps, provider lock-in and a low-cost migration path.

## Executive result

Two genuinely useful source bases were inspected:

1. **Edgegap Lyra sample** — closest practical UE reference. Its repository contains a C++ plugin and configuration specifically for Lyra / Unreal Engine 5.8, using an external matchmaker, latency beacons, ticket polling, server travel, EOS server sessions, and server self-stop. The repository reports an end-to-end test on UE 5.8.4 dated 2026-11-02, including two clients matched to one server. It is Apache-2.0 for the sample's own files. This is a strong source-level reference, but it is provider-specific and not proof of Android/iOS support.
2. **Google Global Multiplayer Demo** — broad architecture and backend reference combining Open Match, Agones, regional ping discovery, a Go frontend, Match Function, Director and Unreal plugin. Its repository is Apache-2.0. However, the README says it currently uses Unreal Engine 5.2.0 and its default deployment creates multiple GKE clusters, Spanner and other resources with potentially significant cloud costs. Do not adopt its full deployment as-is.

**Preliminary direction:** use Edgegap's plugin as the most relevant UE 5.8 code reference, Google demo for provider-neutral architecture patterns, and keep our own backend contracts independent from either provider. Do not select Edgegap, Google Cloud, Open Match, Agones or Kubernetes as a final production dependency yet.

## 1. Edgegap Lyra sample — source inspection

Repository: https://github.com/edgegap/game-sample-unreal-engine-lyra
License file: https://github.com/edgegap/game-sample-unreal-engine-lyra/blob/main/LICENSE
License: Apache License 2.0 for repository files. Lyra and Unreal Engine remain subject to Epic's own terms; they are not relicensed by this repository.

Inspected source files:
- Plugins/EdgegapIntegration/Source/EdgegapIntegration/Private/EdgegapSessionSubsystem.cpp
- Plugins/EdgegapIntegration/Source/EdgegapIntegration/Private/EdgegapServerSubsystem.cpp
- README.md
- LICENSE

### What the C++ client subsystem actually does
- Replaces Lyra's session-hosting subsystem for online hosting.
- Requests the provider's beacon list and measures latency.
- Sends a ticket with latency measurements and a playlist/profile.
- Polls the ticket status.
- Reads the assigned server address and named external port.
- Uses ClientTravel to connect.
- Deletes/cancels a ticket when the search is abandoned.
- Has retry behavior for early connection drops during server map travel.

This is concrete reusable UE C++ logic for the client lifecycle, not just pseudocode.

### What the server subsystem actually does
- Exists only on Dedicated Server.
- Detects provider deployment environment variables.
- Maps the assigned matchmaker profile to a game playlist.
- Fixes the advertised EOS session port to the provider's external port.
- Tracks human player login/logout.
- Stops an empty matchmaker-created deployment after a grace period or a no-player timeout.
- Uses provider-injected deployment stop URL/token.

### Important limitations and security review
- The client subsystem sends a provider matchmaker token. The sample states that this token can create/read tickets only; it is not the server secret. We must independently validate the exact permissions and scope before shipping any token in a client.
- The dedicated server's provider secret is held in deployment environment variables, not packaged in the game. Preserve this separation.
- The sample's client receives an address/port and travels to it. The inspected flow does not establish a Plague-Strike-specific, single-use, match-bound admission credential. We must add or integrate server-side admission authorization; do not assume EOS session discovery alone is equivalent to a secure join ticket.
- Provider-specific deployment environment variables and stop API create lock-in. Keep these behind a provider adapter.
- The repository is a Lyra integration. Plague-Strike Zombie is not Lyra. We can reuse concepts and possibly plugin code after dependency/API review, but cannot assume drop-in compatibility with our own game classes/subsystems.
- The sample uses Epic account login for its demonstration. For our Steam-first product, identity must be integrated through the intended Steam/EOS Connect path; do not require Epic account login without a separate decision.
- The sample's demonstrated client platform is Windows and its server is Linux. Android and iOS are not established by this sample.

### Exact source-level findings
- Client: beacon GET, ticket POST, ticket GET polling, ticket DELETE, assignment parsing, ClientTravel.
- Server: Dedicated Server-only subsystem, environment-based deployment detection, EOS session port correction, human-player empty-server detection, deployment stop request.
- README reports tests with UE 5.8.4, two queued clients, EOS session registration, and self-stop. The README explicitly says Browse/Quick Play discovery from a second Epic account was not yet verified.

**Verdict:** highest-priority UE 5.8 integration reference. Do not copy blindly; isolate provider-specific calls and add our admission/security layer.

## 2. Google Global Multiplayer Demo — source inspection

Repository: https://github.com/googleforgames/global-multiplayer-demo
License: Apache-2.0 (LICENSE inspected).

Inspected source files:
- services/open-match/matchfunction/mmf/matchfunction.go
- services/open-match/director/main.go
- game/Plugins/Agones/Source/Agones/Private/AgonesComponent.cpp
- game/README.md
- README.md
- LICENSE

### What is genuinely reusable
- Open Match Match Function example: queries tickets, scores them by skill and latency, sorts them, and creates match proposals.
- Director example: fetches proposals, asks Agones to allocate a server, and assigns the resulting connection to the tickets.
- Unreal Agones component: talks to the local Agones SDK sidecar over HTTP/WebSocket, sends health pings, reads GameServer state, marks the server Ready and watches state changes.
- Regional architecture: one allocation endpoint per region, with a region selector.
- Backend split: frontend/authentication, ping discovery, player profile, match function and director.

### Code-level caveats found
1. Its Match Function uses a simple score skill - latency/1000, sorts tickets, and groups a fixed number. It does not implement our final party-aware, playlist/build-compatible, anti-abuse matchmaking rules.
2. Its Director has a TODO saying regions should be environment-configured.
3. Its Director allocates a server and then blindly uses ports[0]; a production adapter must select a named port and validate protocol/port mapping.
4. The sample assigns a connection address to tickets. It does not implement our complete match-bound, player-bound, short-lived one-use join credential.
5. The shown gRPC connection uses insecure transport credentials for an internal service endpoint. Do not expose that pattern across an untrusted network; production service-to-service communication needs authenticated transport and network isolation.
6. The game README identifies Unreal Engine 5.2.0. This is not our UE 5.8 baseline and requires a compatibility port/review.
7. The deployment is Google Cloud/GKE-centric. The README warns that the default setup creates multiple Kubernetes clusters, Spanner and more, and can incur significant costs.

**Verdict:** excellent architecture/code-learning source, but not a ready-to-deploy low-cost backend for Plague-Strike Zombie. Reuse algorithms/contracts selectively, not its default cloud topology.

## 3. Comparison

| Requirement | Edgegap UE 5.8 sample | Google demo |
|---|---|---|
| UE 5.8-specific client integration | Yes, Lyra-specific | No, README says UE 5.2 |
| Client latency measurement | Yes, provider beacons | Yes, regional ping discovery |
| Ticket lifecycle | Yes | Open Match |
| Match grouping logic | Provider matchmaker | Open Match Match Function |
| Dedicated Server allocation | Provider service | Agones |
| UE server lifecycle code | Provider stop integration | Agones SDK component |
| EOS server session | Yes | Not the main focus |
| Linux Dedicated Server | Yes | Yes |
| Android/iOS demonstrated | No | No |
| Provider-neutral | No | Partly; infrastructure is GCP-centric |
| Apache-2.0 sample code | Yes | Yes |
| Can run production at zero cost | Not established | No; deployment can be costly |

## 4. What we should build around, not from scratch

Keep our own interfaces and data contracts:
- IMatchmakingProvider: create/read/cancel ticket.
- IRegionLatencyProvider: list region endpoints and validate latency reports.
- IServerAllocator: allocate/release server and report health.
- IJoinAuthorization: issue and validate a short-lived credential bound to player + match + server.
- IGameServerLifecycle: register, ready, heartbeat, match started/ended, empty, shutdown.
- IPlatformIdentity: verify Steam/EOS platform identity and link it to our internal player identity.

Then adapters can target:
- Edgegap or another managed provider;
- Open Match + Agones in infrastructure we control;
- a minimal self-managed allocator;
- a future provider without rewriting client/gameplay code.

Do not create all adapters now. Define contracts and select one implementation only after a cost/feasibility comparison.

## 5. Cost and operating model
- Open-source code being Apache-2.0 does not mean the hosted compute, bandwidth, database, monitoring or operations are free.
- Edgegap's sample demonstrates stopping matchmaker-created deployments when empty; this can reduce idle server runtime, but it does not prove the entire service is free.
- Google demo's own README explicitly warns about significant cloud costs.
- No paid hosting provider selected.
- No always-on official server fleet approved.
- Community servers remain a separate, community-operated capacity path; they are not silently treated as official matchmaking capacity.

Before any provider decision, require a written cost model: per server-minute, CPU/RAM profile, region availability, bandwidth/egress, minimum charges, idle billing, build/storage, control-plane fees, and expected monthly scenarios.

## 6. Recommended next work
1. Add provider-neutral matchmaking/allocator interfaces to the backend design (documentation first).
2. Compare the Edgegap sample's actual API contract and deployment model against our existing backend's HTTP conventions.
3. Inspect EOS Connect and Steam identity verification separately; do not require Epic login for Steam players.
4. Define a secure join credential protocol and server-side validation before accepting any assigned address from a matchmaker.
5. Review mobile client support and platform transport independently.
6. Only then decide whether to prototype Edgegap, Open Match/Agones, or a simpler adapter.

## 7. Verification status
- Edgegap repository source files and Apache-2.0 LICENSE inspected.
- Google repository source files and Apache-2.0 LICENSE inspected.
- README-reported Edgegap UE 5.8.4 test results are attributed to repository maintainers; independently reproduced by us: no.
- Google demo UE 5.2 version and GCP cost warning are from its README.
- No code copied into our repository.
- No UE 5.8 build or runtime test performed.
- No Android/iOS validation performed.
- No provider or hosting contract selected.