# Research 012 — Dedicated Server Capacity Planning, Load Testing and Autoscaling Policy

**Date:** 2026-12-15  
**Project:** Plague-Strike Zombie  
**Status:** Research and design only. No UE 5.8 server benchmark, production load test, autoscaler, hosting integration or cost forecast has been implemented or executed.

## 1. Objective

This document turns the network-quality design in Research 011 and the hosting lifecycle in sections 18–20 into a measurable capacity and scaling plan.

The governing product constraint remains: official matches run on authoritative Dedicated Servers; players do not host official matches; the developer should avoid paying for idle personal servers. That does not mean every hosting model can deliver instant matches at zero idle cost. Cold starts, warm capacity, allocation delay and provider billing must be measured and exposed as explicit trade-offs.

The goal is not to guess how many players one machine can host. It is to define how PSZ will measure that number, protect live matches, scale capacity and stop spending when demand is absent.

## 2. Capacity units — do not confuse players, matches and machines

PSZ needs separate capacity metrics:

- **Match capacity:** maximum supported players in one match, a game-design decision.
- **Process capacity:** number of concurrent matches one server process can host. Initial target should be one match per process unless later profiling and isolation review prove safe reuse.
- **Instance capacity:** number of server processes that fit on one VM/host/container node without violating CPU, memory, network and isolation budgets.
- **Fleet capacity:** number of ready, allocatable processes across a provider region/fleet.
- **Placement capacity:** number of new match allocations the system can complete within its latency/queue-time policy.
- **Backend capacity:** concurrent matchmaking, reservation, auth and control-plane requests; independent from game-server simulation capacity.

A provider reporting many available compute instances does not prove PSZ can run that many stable matches. A match slot is usable only when a compatible build is running, the process is healthy, required ports are reachable, the server is authenticated, and the backend can safely reserve/admit the roster.

## 3. Initial isolation and density policy

For the first production design, retain the one-match-per-server-process model already proposed in sections 18–19 and 27. This is a conservative starting boundary, not a claim that one match must always consume one entire physical VM.

Distinguish:
- one match per UE Dedicated Server process;
- one or more isolated processes per host/VM only after measured resource headroom and security isolation are established;
- one provider allocation unit may be a VM, container, pod or managed game-server process depending on provider.

Do not put multiple unrelated matches inside one UE process merely to improve utilization. That would increase the blast radius of crashes, memory corruption, CPU contention and accidental cross-match state exposure.

If later host density is increased, each process must retain independent match identity, port allocation, credentials, resource limits, logs and lifecycle state. Test noisy-neighbor behavior and ensure one overloaded match cannot starve another.

## 4. Benchmark methodology before capacity claims

No reliable match-per-machine figure can be derived from the current Node.js backend repository. The UE project and server binary do not yet exist in the inspected repository, and no real match workload has been profiled.

When hardware is available, benchmark the actual pinned UE 5.8 Linux Dedicated Server build with:
- target player count and a stress count above target;
- representative maps, AI/bot load if bots are later included, player movement, manual bhop/air-strafing/long-jump, weapon fire, penetration, grenades, mines, infection transitions and round objectives;
- realistic replication relevancy and network impairment;
- release configuration, production content and the intended container/runtime;
- CPU, memory, network and disk telemetry;
- cold process startup, map load, match startup, graceful drain and shutdown.

Run separate tests for:
1. **Single-match baseline:** one process on an otherwise idle host.
2. **Host-density test:** gradually increase isolated processes per host.
3. **Peak-combat test:** maximum expected simultaneous actors, projectiles and state changes.
4. **Long-duration soak:** memory growth, handle/socket leaks, fragmentation and periodic degradation.
5. **Churn test:** repeated start/stop, map/session transitions, crashes and restarts.
6. **Failure test:** kill a process, terminate a host, remove network access, lose backend connectivity and test provider/allocator recovery.
7. **Network impairment test:** use the Research 011 latency, jitter, loss, reordering and reconnect matrix.
8. **Build-upgrade test:** deploy a new server build while old matches are active; verify no live match is interrupted by routine rollout.

Record distributions, not just averages: p50/p95/p99 frame time, CPU, memory, packet rates, bandwidth, startup time and placement delay. Averages can hide brief stalls that are especially damaging to a shooter.

## 5. Performance budgets and saturation signals

Do not freeze numeric limits until measurements exist. Establish per-build budgets for:

- game-thread and server-frame time;
- replication CPU time and per-connection bandwidth;
- total process CPU and memory;
- host CPU/memory pressure and process count;
- packet send/receive rate, drops and socket errors;
- server readiness and health-check response time;
- startup, map load, match start and shutdown durations;
- match allocation and player admission latency.

Use separate health dimensions:
- **Process liveness:** process exists and can respond to a minimal local health check.
- **Game readiness:** correct build/map/config loaded; server identity verified; no match assigned yet; safe to allocate.
- **Match health:** simulation and networking remain within measured budgets; match state is coherent.
- **Provider health:** host/node/region and port allocation remain available.
- **Backend/control-plane health:** allocator, reservation and admission services are reachable and operating correctly.

A process can be alive but not ready. A match can be active but degraded. A provider instance can be running while the game server has failed. Never collapse these into one boolean.

Recommended response to saturation:
1. Mark the affected server/host as degraded.
2. Stop assigning new matches to it.
3. Preserve already active matches when safe; do not terminate healthy matches solely because a neighboring process is busy.
4. Capture bounded diagnostics and health metrics.
5. Apply a documented drain/termination or recovery action.
6. Reconcile allocation state so a failed server cannot remain falsely marked available.

## 6. Autoscaling: demand signals, buffers and cold starts

Autoscaling should react to **allocatable ready capacity** and placement demand, not only raw CPU utilization.

Candidate signals:
- queued match requests by region and mode;
- ready allocatable game-server processes;
- reserved/starting/healthy/active/draining/failed process counts;
- measured process startup and readiness duration;
- allocation success/failure and timeout rate;
- server saturation and host resource pressure;
- cost/spend ceiling and provider quota headroom.

A simple conceptual target is:

`requiredReadyCapacity = forecastNearTermMatchDemand + safetyBuffer`

This is a control objective, not a literal formula to deploy without smoothing, cooldowns, region constraints and provider startup measurements.

**Scale-to-zero:** reduces idle compute spend, but a match may wait for provider allocation, VM/container startup, image pull, UE process startup, map load and readiness verification. The exact cold-start time is unknown until measured.

**Warm buffer:** improves time-to-match but creates idle compute cost. A buffer should be region-specific, bounded by an explicit budget and adjusted using real demand patterns.

**Recommended initial policy:** begin with a zero-warm-capacity prototype and measure cold-start experience. If that is unacceptable, add the smallest region-specific warm buffer supported by actual peak-hour data and a spend ceiling. Do not keep a permanently large fleet by default.

## 7. Provider model comparison — operational consequences

### Managed hosting such as Amazon GameLift Servers

AWS documents a queue-based placement system that considers player latency, fleet capacity and cost, searches multiple fleets/regions, and reports placement/queue metrics. Its managed fleets can add/remove EC2 capacity; backend services remain responsible for secure service calls and PSZ-specific player grouping/flow. Game server software still needs provider SDK integration and lifecycle callbacks.

Important implication: managed hosting can reduce infrastructure operations, but it does not remove PSZ's backend, identity, admission, game-server lifecycle or performance-testing responsibilities.

AWS documents latency policies and gradual relaxation as one possible placement strategy. PSZ should use a similar explicit policy if adopting a provider queue: do not silently place a party on a region that violates the published quality rules. The actual limits remain unselected.

### Agones on Kubernetes

Agones FleetAutoscaler supports maintaining a buffer of ready game-server instances and scaling a Fleet in response to demand. The official specification documents buffer policies and fixed-interval reconciliation. This provides control, but PSZ would own Kubernetes cluster operations, node capacity, networking, upgrades, monitoring, security and incident response.

The Agones docs also describe Counters/Lists as Beta in the current reference. Do not build a critical PSZ capacity guarantee on a feature whose lifecycle/compatibility has not been validated for the pinned Agones release.

### Edgegap and other managed/on-demand providers

Continue the provider-neutral lifecycle defined in section 18. A provider should be selected only after verifying:
- actual UE 5.8 Linux Dedicated Server compatibility;
- supported regions and player latency;
- cold-start and warm-start distributions;
- process/instance density and resource isolation;
- port allocation and UDP reachability;
- graceful termination and active-match protection;
- capacity quotas and regional failover;
- per-match compute, egress, storage and control-plane billing;
- operational metrics, incident process and data-processing terms.

Do not infer a provider's production suitability from a marketing page, sample project or public price alone.

## 8. Queue backpressure and overload policy

Matchmaking must not accept an unlimited number of match requests when no capacity is available.

Required controls:
- bounded queue length and bounded queue age;
- per-account and per-party request limits;
- deduplication/idempotency for repeated queue joins;
- explicit states: queued, searching, allocating, server-starting, ready, failed, cancelled, expired;
- per-region queue visibility and capacity estimates;
- allocation timeout and bounded retry policy;
- cancellation that safely releases any pending reservation/allocation;
- fair scheduling so one region/mode or abusive account cannot monopolize all capacity;
- clear player-facing messaging when demand exceeds available capacity.

When capacity is exhausted:
1. keep the request queued only within its published timeout;
2. offer another eligible region only under the defined latency/consent policy;
3. stop creating additional allocations when provider quota or spend guardrails are reached;
4. fail closed if the server cannot be authenticated or bound to the requested match;
5. never fall back to player-hosted/P2P official matches.

## 9. Cost model and spend protection

The cost model must be built from observed provider invoices/usage, not a guessed universal cost per match.

Track separately:
- game-server compute time;
- warm idle capacity;
- image/container storage and registry egress;
- game traffic egress and relay charges;
- orchestration/control-plane fees;
- backend compute/database/cache;
- logs, metrics, traces and retention;
- DDoS/network protection;
- build and CI compute.

For a metered provider, the basic compute estimate is:

`compute_cost = Σ(instance_or_process_runtime × applicable_rate)`

Then add network egress, storage, orchestration, monitoring and taxes/fees where applicable. Verify each provider's billing granularity and minimum charge before using the formula in a forecast.

Mandatory controls:
- hard monthly budget alerts and provider-side spending controls where available;
- per-region and per-build allocation ceilings;
- maximum concurrent matches and maximum warm buffer;
- kill switch for new allocations that preserves safe handling of active matches;
- rate limits against queue/allocation abuse;
- alert on unexpected idle capacity, orphaned servers and stuck allocations;
- daily reconciliation between PSZ allocation records and provider inventory/billing exports.

A budget alert is not necessarily a hard spend cap. Verify provider capabilities; implement PSZ-side admission ceilings as an independent control.

## 10. Deployment and rollout safety

Server build rollout must be match-aware:
- New matches use the approved current build.
- Active matches remain on their original compatible server build until completion, unless a security emergency requires a documented termination.
- Old server processes are drained from new allocations.
- Provider readiness is not accepted until build ID, protocol version, image digest, server identity and match configuration are verified.
- Rollback promotes a previously approved immutable artifact/image digest; do not rebuild old source and assume it is identical.
- Capacity must exist to run old and new builds concurrently during a safe rollout, or the rollout must wait until old matches drain.

Do not auto-scale a new build into production before its staged acceptance tests pass.

## 11. Acceptance tests and operational dashboards

Before launch, require:
- cold start p50/p95/p99 by region and build;
- ready-to-allocate capacity and time-to-placement;
- allocation success/failure/timeout rate;
- queue length/age and cancellations;
- active matches, active processes, ready buffer and draining processes;
- server frame-time and replication saturation distributions;
- host CPU/memory/network utilization;
- per-match compute and egress cost;
- crash/restart rate and orphan allocation count;
- region outage and failover behavior;
- provider quota exhaustion and billing export reconciliation;
- deployment rollback with active matches;
- no new allocation when spend, security or health guardrails are exceeded.

Run tests at zero demand, normal demand, peak demand, sudden spike, prolonged peak, regional outage and provider API outage. Use synthetic load only in a controlled environment and never point destructive tests at production players.

## 12. Repository and implementation status

The existing backend repository audit found Node.js/PostgreSQL service code and no UE 5.8 game project, Linux server binary, container image, provider SDK integration or production hosting environment.

- Per-process capacity: unknown; no PSZ server binary benchmark.
- Match size and process density: no new values selected.
- Host density: not tested.
- Cold-start distribution: unknown.
- Warm buffer size: not selected.
- Agones/AWS/Edgegap provider: no final provider selection or integration.
- Autoscaler and queue backpressure: design only; no production policy/code.
- Cost per match: cannot be confirmed without provider usage and real server runtime.
- Production dashboards/alerts/budget controls: not implemented or verified.
- Load, soak, chaos, region-failover and rollback tests: not executed.

## 13. Implementation sequence

1. Produce the first UE 5.8 Windows client + Linux Dedicated Server build.
2. Establish one isolated match process and collect baseline performance.
3. Run single-match, peak-combat, soak and host-density benchmarks.
4. Define measured resource budgets and server health/readiness contracts.
5. Implement provider-neutral bounded allocation/queue behavior in a test environment.
6. Prototype cold-start deployment with at least one candidate provider; measure p50/p95/p99.
7. Add a minimal warm buffer only if measured player wait time requires it and the budget permits it.
8. Add provider quotas, spend ceilings, orphan reconciliation and match-safe rollout.
9. Run region outage, provider outage, quota exhaustion and rollback exercises.
10. Select provider and production capacity only from evidence gathered by the prototype.

## 14. Official references reviewed

- Amazon GameLift Servers — How hosting works: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/gamelift-howitworks.html  
  Documents client/backend/server/placement/fleet responsibilities, server lifecycle integration and managed fleet capacity behavior.
- Amazon GameLift Servers — Game session queues: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/queues-intro.html  
  Documents placement across fleets/regions, latency/capacity/cost priorities, queue metrics and regional redundancy.
- Amazon GameLift Servers — Prioritize placements: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/queues-design-priority.html  
  Documents latency data, average latency prioritization and configurable latency policies.
- Amazon GameLift Servers — Player latency policies: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/queues-design-latency.html  
  Documents latency caps and staged relaxation behavior.
- Agones — Fleet Autoscaler Specification: https://agones.dev/site/docs/reference/fleetautoscaler/  
  Documents buffer and other fleet autoscaling policies; current Counters/Lists feature is marked Beta in the current documentation.
- Epic Games — Network Profiler (page surfaced as UE 5.9): https://dev.epicgames.com/documentation/en-us/unreal-engine/using-the-network-profiler-in-unreal-engine  
  General guidance for identifying actor/RPC/property bandwidth costs; exact tooling/build requirements must be verified against UE 5.8.

**Conclusion:** PSZ must not publish a match-per-machine capacity, guaranteed queue time, cold-start target or cost-per-match figure until a real UE 5.8 Linux Dedicated Server build has been benchmarked on the candidate hosting hardware. Autoscaling and provider selection remain gated on measured performance, startup distributions, region quality and spend controls.
