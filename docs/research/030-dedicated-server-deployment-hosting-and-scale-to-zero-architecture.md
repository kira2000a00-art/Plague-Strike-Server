# Research 030 — Dedicated Server Deployment, Hosting and Scale-to-Zero Architecture

**Project:** Plague-Strike Zombie (PSZ)  
**Status:** research and architecture proposal only; no provider selected, account created, cloud resource deployed, runtime code changed or invoice inspected  
**Repository / PR baseline:** Research branch `research/steamworks-backend-scope-audit`; preceding server-identity research commit `2462b5906a9329943ae231e135a668598b0db14d`  
**Engine baseline:** Unreal Engine 5.8 remains fixed.  
**Target clients:** Windows PC, Android and iOS; official matches use PSZ-controlled dedicated servers, never player-hosted listen servers or P2P authority.  
**Pricing checked:** 15 December 2026; public list prices and product terms can change and must be rechecked before procurement.

## 1. Executive summary

PSZ should keep its dedicated-server deployment architecture provider-neutral and build toward **match-scoped, on-demand compute with a hard scale-to-zero path**. A match allocation should create or allocate a server process, wait for application-level readiness, bind it to one trusted match, admit only the roster authorized by PSZ, drain it after the match, persist the result, and terminate the billable compute.

The product requirement is not simply "use autoscaling". The relevant economic and operational target is:

- no permanent fleet of idle game-server machines by default;
- no minimum warm pool unless measured matchmaking wait-time data justifies it and an explicit budget permits it;
- strict limits on concurrent allocations, startup attempts, runtime, retries and provider spend;
- reconciliation that finds and terminates orphaned resources;
- no player-visible fallback to listen-server or P2P hosting if infrastructure is unavailable;
- a control plane and database budget that is accounted for separately from match compute.

A zero-idle-compute design does **not** mean the entire online service costs zero while no matches run. The PSZ backend, database, matchmaking, status/monitoring, storage, registries and possibly provider control-plane resources may continue to incur charges. Some managed products also retain a minimum fleet, standby or regional capacity unless configured otherwise.

### Current recommendation

1. Preserve the PSZ-owned matchmaker and backend as the authority for match formation, roster, allocation intent, server identity and admission.
2. Define a narrow hosting-provider adapter. Do not let provider-specific SDK types leak into gameplay, matchmaking policy or player-facing APIs.
3. Prototype a cold-start path first and measure it in the target regions with a real UE 5.8 Linux Dedicated Server artifact.
4. Compare Edgegap Edge Cloud, Amazon GameLift Servers and PlayFab Multiplayer Servers as managed candidates; retain Agones/Kubernetes as a later self-operated option, not the default for a solo developer's first release.
5. Do not select a vendor or reserve capacity from public marketing claims alone. Verify UE 5.8 packaging, Linux runtime compatibility, UDP networking, region coverage, startup percentiles, actual invoice dimensions, quotas and support terms in a prototype.
6. Start with zero warm game-server instances where the selected provider permits it. Add a small, capped warm buffer only if measured queue latency and player abandonment justify its recurring cost.

This is an architecture recommendation, not a provider selection, budget approval, quote or claim that any provider integration already exists.

## 2. Scope and relationship to earlier research

This document narrows deployment and hosting concerns that were previously treated at a broader level:

- Research 012: capacity units, load testing, autoscaling signals, buffers, queue backpressure and performance measurement.
- Research 014: infrastructure economics, allocation quotas, spend guardrails, resource-abuse resistance, cost attribution and orphan cleanup.
- Research 027: secret storage, workload identity, credential rotation and compromise response.
- Research 028: API trust boundaries, ingress controls, abuse resistance and the absence of production network-edge verification.
- Research 029: PSZ server-instance identity, heartbeat credentials, state transitions, provider identity and missing orchestration integration.

Research 030 does not replace those documents and does not repeat their detailed test matrices. It connects their requirements into a deployable provider-neutral lifecycle and evaluates current public hosting models.

## 3. What the repository currently proves — and does not prove

The backend repository is a Node.js/TypeScript and PostgreSQL service, not an Unreal Engine game repository. Its README describes a community server directory and includes admission/reservation foundations, but the inspected project tree and earlier audits do not establish a built UE server, production hosting adapter or deployed game-server fleet.

Research 029 inspected the official server registry introduced by migration 014. It found a PSZ instance UUID, provider resource ID, region/build/port/capacity fields, a random per-instance heartbeat bearer credential whose digest is stored, monotonic heartbeat checks and a bounded stale sweep. It also found material gaps:

- registry code is not composed into the current production API runtime or exposed through a heartbeat HTTP route;
- no authenticated orchestrator provisioning endpoint or provider adapter is integrated;
- heartbeat credential rotation/revocation and sequence-poisoning mitigation are missing;
- no complete allocator-owned lifecycle transition policy is enforced;
- stale cleanup is not shown as a scheduled production worker;
- no UE 5.8 server process integration, Linux server artifact or cloud deployment is present.

Therefore, this document must not describe the current registry as a working hosting platform. It is a source-inspected foundation with unconnected lifecycle pieces.

## 4. Provider-neutral target architecture

Separate the system into four planes:

### 4.1 Product and matchmaking plane — PSZ-owned

Responsibilities:

- authenticate players and resolve canonical PSZ accounts;
- form a fair match and freeze the roster;
- select an eligible region using measured latency and policy;
- request one server allocation with an idempotency key;
- enforce per-account, party, global and regional concurrency limits;
- issue short-lived player admission grants only after the server is bound to the allocation;
- publish queue, allocation and failure state to clients.

The client must never call a hosting-provider API directly and must never choose an arbitrary provider resource or server address as proof of authorization.

### 4.2 Hosting control plane — provider adapter

Responsibilities:

- create, allocate or locate a server resource using a provider API;
- pass a minimal, short-lived workload bootstrap identity;
- request the selected build and region;
- observe provider resource state and connection endpoint;
- stop accepting new work during drain;
- terminate the resource and confirm deletion;
- report provider errors and usage identifiers to PSZ.

The adapter must normalize provider states into PSZ-owned states. Provider status strings are not PSZ policy.

### 4.3 Game-server data plane — UE 5.8 Dedicated Server

Responsibilities:

- start headlessly as a server target;
- load the exact immutable build/content version assigned by the allocator;
- bind the configured UDP port;
- authenticate its workload identity and enroll against its PSZ instance record;
- report application readiness only after map/game mode/network initialization and match configuration validation;
- accept the single assigned match and authorized player roster;
- validate admission grants independently of client-supplied claims;
- report liveness and bounded operational observations;
- finish the match, persist authoritative result data and exit cleanly when drained.

The server must not contain Steam Publisher keys, EOS trusted-server secrets, cloud-provider master credentials or long-lived orchestration credentials in a public client build. Use provider workload identity or a narrowly scoped short-lived bootstrap credential where supported.

### 4.4 Observability and billing plane

Maintain an internal mapping between PSZ allocation ID, match ID, PSZ server-instance ID, provider resource ID, region, build/image digest, lifecycle timestamps and provider usage record. Avoid placing player names, email addresses, platform IDs, IP addresses or secrets in provider billing tags.

Use provider billing exports/invoices to reconcile actual usage. Application timestamps alone are not authoritative evidence of billable start/end time.

## 5. Canonical lifecycle and state ownership

The target lifecycle is:

1. **Requested** — PSZ accepts a bounded allocation request and records an idempotent allocation ID.
2. **Provisioning** — provider resource creation/allocation has been requested; retries use the same idempotency identity where supported.
3. **Booting** — OS/container and server process are starting. A running VM/container is not yet a ready game server.
4. **Enrolling** — server proves its workload/bootstrap identity, receives a PSZ instance identity and obtains only the scoped configuration needed for this allocation.
5. **Ready** — the game process reports application-level readiness; build, protocol, region, port, match binding and capacity checks pass.
6. **Allocated** — PSZ allocator atomically reserves the instance for one match and binds the immutable roster/allocation. No other allocation can claim it.
7. **InMatch** — the server has started the match and reports bounded lifecycle observations.
8. **Draining** — no new players or allocations may join; current match completion or controlled abort is handled according to policy.
9. **Finalizing** — authoritative result, audit events and required telemetry are persisted idempotently.
10. **Terminating** — provider termination has been requested; PSZ retains the resource mapping until deletion is confirmed.
11. **Terminated** — resource deletion is confirmed and the allocation is closed.

Failure states must be explicit: ProvisioningFailed, BootFailed, EnrollmentFailed, ReadinessTimedOut, AllocationExpired, ServerUnhealthy, MatchAborted, FinalizationFailed and TerminationUnconfirmed. Each needs an owner, retry policy, deadline, player-facing result and reconciliation behavior.

### State ownership rules

- The provider owns infrastructure facts such as VM/container existence and provider-side health.
- The UE process may report application observations, but its heartbeat is not independent proof of integrity or match result.
- PSZ owns allocation, match binding, roster, admission authorization, result acceptance and global policy.
- Only the allocator/control plane may move an instance into or out of allocation-owned states.
- A late heartbeat must not resurrect a terminated or fenced instance.
- Every state-changing operation needs a stable request ID, expected prior state, version/fencing token and idempotent result.
- Termination must be retried and reconciled until the provider confirms deletion or a documented provider-side terminal condition is reached.

## 6. Cold start, warm buffer and scale-to-zero policy

### 6.1 Default policy

Begin with a zero warm game-server buffer in every region. When a valid match is formed, request compute. Keep the match queue alive while provisioning proceeds, subject to a bounded player wait deadline and transparent status updates.

The first release should not pay continuously for a fleet of idle servers merely to conceal an unmeasured startup delay.

### 6.2 When a warm buffer may be justified

A warm buffer is a latency-versus-cost decision, not a default reliability requirement. Consider it only after recording:

- p50/p95/p99 time from allocation request to application readiness;
- queue wait and player abandonment during cold starts;
- regional demand arrival rate and burstiness;
- provider instance startup variance and quota exhaustion;
- warm instance idle duration and utilization;
- cost per completed match with and without warm capacity.

Any warm buffer must have a hard maximum, regional cap, expiry, budget owner and automatic scale-down. A standby floor of one per region can become a permanent recurring bill across many regions.

### 6.3 Scale-to-zero is not instantaneous

A zero-capacity fleet can still have a cold-start delay while provider compute is allocated, image/container is prepared and the game process initializes. PSZ must not promise a queue-time target until this has been measured.

Scale-to-zero also does not remove the cost of backend/database/control-plane resources that remain online.

### 6.4 Matchmaking behavior during cold start

- Do not tell players a match is ready until the server has passed application readiness and allocation binding.
- Do not issue join grants before the target server and match binding are durable.
- Keep party/roster membership stable during the bounded provisioning phase.
- If the deadline expires, cancel the allocation idempotently, notify players and return them to a defined queue/requeue state.
- Do not silently weaken region latency limits to find capacity.
- Do not fall back to a player-hosted server or P2P topology.
- Protect provisioning endpoints with rate limits, concurrency quotas, per-account controls and abuse detection.

## 7. Hosting candidate comparison

The following comparison reflects public product documentation and public list-price pages checked on 15 December 2026. Features, supported regions, price sheets and contractual terms can change. A product page is not proof that a specific PSZ build, UE 5.8 toolchain, target region or required feature is compatible.

| Candidate | Operating model | Scale-to-zero / idle behavior | Main advantages | Main costs and risks |
|---|---|---|---|---|
| Edgegap Edge Cloud | Managed on-demand container deployments | Public pricing says zero active servers = $0 for Edge Cloud compute; billed per vCPU-minute while deployed | Simple match-scoped deployment model; broad advertised edge footprint; Unreal-specific deployment guide | Per-minute compute plus egress; documented 24-hour consecutive runtime limit for Edge Cloud containers; must validate region availability, cold start, UDP, quotas and actual placement |
| Amazon GameLift Servers | Managed game-server hosting, including Linux container fleets | Current docs describe scale-to/from-zero for supported fleet locations; first request can trigger scale-out | Mature game-session/fleet model, server SDK/plugin, capacity and placement controls, public billing model | More integration and AWS control-plane complexity; regional instance prices differ; minimum/standby choices and non-game AWS resources can still cost money |
| PlayFab Multiplayer Servers (MPS) | Managed Azure-based game-server hosting using Windows or Linux game-server builds | Dynamic Standby adjusts standby target to avoid pool starvation; it is not itself proof of zero standby or zero idle cost | Managed game-server operations, containerized test/production workflow, dynamic standby and broad Azure infrastructure | VM instance hours, egress and storage; standby capacity may be billable; included free quota and current regional rates need account-specific confirmation |
| Agones on Kubernetes | Self-operated open-source game-server orchestration on Kubernetes | Fleet autoscaler manages ready server buffers; cluster autoscaler can remove empty nodes where cloud integration and minimums allow | High control, provider portability, explicit GameServer/Fleet lifecycle and extensibility | PSZ must operate Kubernetes, nodes, upgrades, networking, autoscaling, security, monitoring and incident response; cluster/control-plane and minimum-node costs may remain |
| Raw cloud VMs / custom container scheduler | PSZ operates provider VMs and its own scheduler | Can be designed to terminate all game compute between matches, subject to provider capabilities | Maximum control and potentially simple primitives | Highest custom orchestration burden; must implement placement, health, quotas, cleanup, rollout, security and failure recovery |

### 7.1 Edgegap Edge Cloud

Public Edgegap pricing currently lists:

- Edge Cloud on-demand compute at **$0.00115 per vCPU per minute**;
- **$0.10 per GB** monthly egress;
- no commitment for Edge Cloud and a public statement that zero active servers means $0 for that hosting compute;
- a stated maximum of 24 consecutive hours for Edge Cloud container runtime;
- Private Fleets as a separate reserved-capacity product, with public pricing of $0.0261 per vCPU-hour and $280 per host/month on the listed 12-month rate, or $350 monthly; the page describes 16 vCPU per host, 14.7 usable.

Illustrative compute-only arithmetic using the listed Edge Cloud rate:

- 1 vCPU × 30 minutes × $0.00115 = **$0.0345**;
- 2 vCPU × 30 minutes × $0.00115 = **$0.069**;
- 2 vCPU × 60 minutes × $0.00115 = **$0.138**.

These are arithmetic examples, not a PSZ match estimate. They exclude egress, any minimum invoice charge, taxes, backend hosting, storage, monitoring and other services. Real match runtime includes startup, initialization, match, result persistence and shutdown. The required vCPU count and memory must come from UE 5.8 benchmarks.

Edgegap's Unreal guide describes packaging a Linux server in a container and deploying it through an API. It states that the Linux build can be built in Docker on Windows/macOS/Linux, while noting Unreal's container support status and the need for a source engine build in the described workflow. This is vendor guidance, not independent verification of UE 5.8 compatibility or a completed PSZ build.

### 7.2 Amazon GameLift Servers

AWS documents managed Linux container fleets, Unreal Engine plugins/server SDK integration and fleet capacity controls. Current AWS documentation describes Scale To/From Zero for supported fleet locations: a location can scale in to zero after a configured period without active game sessions, and a game-session request can trigger scale-out to one instance. AWS explicitly notes that scale-out takes time.

The AWS FAQ states that eligible generation 6 and later GameLift instance types in supported commercial regions have game-server network bandwidth included, and that instance billing is per instance-second with a one-minute per-instance minimum. Eligibility and exclusions must be checked for the exact instance family and region. This special GameLift bandwidth treatment must not be generalized to ordinary EC2, EKS or unrelated AWS services.

GameLift is a serious managed alternative to benchmark. Do not compare its instance-hour rate directly with Edgegap's vCPU-minute rate without normalizing CPU architecture, vCPU count, memory, process density, region, runtime, network treatment and startup/idle behavior.

### 7.3 PlayFab Multiplayer Servers

Microsoft describes MPS as an Azure-based hosting service for containerized game servers, supporting Windows and Linux builds and scaling according to demand. Its documentation exposes standby capacity controls. Dynamic Standby reacts to depletion of the standby pool by increasing the target standby count; this is useful for avoiding pool starvation but can increase idle capacity and cost.

The public pricing page checked during this research listed a limited evaluation allowance of 750 Dasv4 VM hours/month in East US and North Europe, plus a small egress allowance and additional egress charges by zone. The page also stated a VM price change effective 1 November 2026. These details are time- and region-sensitive; recheck the current price sheet and eligibility before treating any included allowance as available to PSZ.

MPS should be tested if its region availability, standby controls, build model and account terms fit the game. Do not mistake an evaluation quota for a permanent production free tier.

### 7.4 Agones / Kubernetes

Agones provides GameServer, Fleet and FleetAutoscaler resources and lifecycle SDK operations such as Ready, Health, Reserve and Shutdown. Its documentation describes fleet buffer autoscaling and integration with Kubernetes cluster autoscaling so empty nodes can be removed when possible.

Agones is an orchestration layer, not a free hosting provider. Compute nodes, Kubernetes control plane, networking, load balancing, storage, observability and engineering operations remain PSZ responsibilities. Scale-to-zero at the game-server Pod level does not automatically prove that the Kubernetes cluster or all cloud resources can reach zero cost.

For a solo developer and an initial release, operating Kubernetes adds a substantial security and on-call surface. Keep Agones as a later option if measured scale, provider portability or control requirements justify the operational cost.

## 8. Pricing normalization and cost model

Do not publish a "cost per match" number until the actual UE server build has been benchmarked and provider billing records reconciled.

For a vCPU-minute provider:

`compute = vCPU\_count × billable\_minutes × price\_per\_vCPU\_minute`

For an instance-hour provider:

`compute = instance\_hours × regional\_instance\_rate`

For network egress:

`egress = billable\_GB × regional\_egress\_rate`

A fuller monthly model is:

`monthly total = match compute + warm capacity + egress + storage + database + backend/control plane + telemetry/logging + security + backups + taxes/fees`

Measure separately:

- compute per completed match and per player-hour;
- startup and drain overhead;
- active versus idle/warm server time;
- egress GB per match and per player-hour;
- provider resource creation failures and orphan duration;
- cost by region, build, match format and provider;
- shared platform cost and its allocation method.

Do not treat Edgegap vCPU-minute pricing as directly equivalent to AWS instance-second or PlayFab VM-hour pricing. Convert to a common workload only after the actual server's CPU, memory, network and session density have been measured.

## 9. Region selection and competitive fairness

The allocator should choose among approved regions using measured player latency and capacity. It must not route a competitive match to a distant region merely because it is cheaper or has spare compute.

Required inputs:

- per-player latency measurements from a trusted measurement path;
- regional p50/p95/p99 network and server startup data;
- current provider capacity and quota state;
- build compatibility and protocol availability;
- regional legal/data-residency and platform availability constraints;
- regional spend and concurrency ceilings.

For team matches, define a documented party/team latency objective and an explicit maximum acceptable latency. Record the policy and reason for a region decision. Do not invent a latency threshold before testing real players and target regions.

Provider placement systems may help choose a location, but PSZ retains its own fairness policy and must validate the resulting region before binding the match.

## 10. Artifact, deployment and release requirements

A hosting integration must deploy immutable server artifacts, not "whatever is latest" at process startup.

Each deployment record should bind:

- PSZ release ID and source commit;
- UE engine version (pinned to 5.8);
- target platform and server target;
- server build ID and gameplay protocol version;
- cooked content version;
- container image digest, if containers are used;
- build toolchain and dependency identity;
- SBOM/provenance reference where available;
- compatible backend API contract;
- approved region and rollout state.

Promotion should be by immutable digest from test to staging to production. A rollback must select a previously approved digest and preserve match-safe compatibility. Do not terminate active matches solely because a new image is being promoted; drain old capacity and stop new allocations first.

No UE 5.8 Linux server artifact, container image, image registry, build pipeline or deployment was created by this research.

## 11. Security and abuse controls

Minimum controls before public allocation:

- provider API credentials stay in a secret manager or protected server-side runtime; never in the game client;
- prefer workload identity and short-lived scoped credentials over long-lived static provider keys;
- separate development, staging and production accounts/projects/roles;
- restrict provider IAM to create/inspect/terminate only the required resource types and regions;
- enforce per-account, party, region and global allocation quotas before provisioning;
- rate-limit and authenticate allocation endpoints; clients cannot specify arbitrary provider resource IDs;
- enforce idempotency keys, bounded retries, request deadlines and maximum server runtime;
- bind one server instance to one allocation/match unless a tested multiplexing design explicitly permits otherwise;
- authenticate heartbeat and control messages; add credential rotation/revocation and fencing against stale or compromised instances;
- verify build/protocol/region/capacity before readiness and admission;
- reject late readiness, stale heartbeat and state transitions from old instance generations;
- terminate orphaned resources with a bounded reconciliation worker;
- log allocation decisions, operator actions and resource lifecycle without recording secrets or unnecessary personal data;
- add global and regional circuit breakers that stop new allocations when cost, provider health or abuse thresholds are exceeded.

Cloud budgets and anomaly alerts are secondary detection mechanisms. They do not replace hard application-level concurrency and allocation caps because provider billing and alerting may be delayed.

## 12. Reliability and failure policy

| Failure | Required PSZ behavior |
|---|---|
| Provider API timeout after create request | Query by idempotency/resource identity before retrying; do not blindly create duplicates |
| Provider quota exhausted | Stop retry storms, mark region capacity unavailable, apply queue policy and alert |
| Instance starts but game process never becomes ready | Fail readiness deadline, terminate resource and reconcile |
| Server reports ready with wrong build/protocol | Reject allocation and terminate or quarantine |
| Server heartbeat stops during a match | Mark suspect/unhealthy after bounded grace; preserve match evidence and apply match-abort/recovery policy |
| Match finishes but result persistence fails | Retry idempotently; do not mark allocation complete until authoritative result handling is resolved |
| Termination request fails | Keep resource in termination-pending state and retry/reconcile; alert on age |
| Provider region outage | Stop new allocations there; use another region only if fairness policy permits |
| Backend/database unavailable | Fail closed for new allocation/admission; do not allow clients to self-authorize |
| Spend circuit breaker trips | Stop new allocations, preserve already-running matches where safe, drain/terminate according to incident policy |

Provider outages and backend outages must not create a P2P/listen-server fallback. A failed match is preferable to silently changing the competitive authority model.

## 13. Cost governance and operations

Every environment needs:

- a maximum concurrent match count;
- a maximum number of provisioning attempts per time window;
- a maximum per-region capacity and spend rate;
- a maximum server process runtime and an explicit extension policy;
- a bounded warm-buffer setting (initially zero);
- provider quotas and budget/anomaly alerts;
- automatic orphan and expired-allocation cleanup;
- owner-routed alerts for quota, spend, provisioning latency, crash rate and termination failures;
- periodic reconciliation between PSZ allocation records and provider resources/usage exports.

Do not make automatic budget alerts the sole emergency stop. The allocator must have a fast application-level circuit breaker. Changes to limits and circuit-breaker overrides require authenticated staff authorization and an audit trail.

## 14. Prototype plan and decision gates

### Gate A — UE 5.8 server artifact

- Build a real C++ Dedicated Server target using the pinned UE 5.8 toolchain.
- Verify Linux server packaging, cooking, runtime libraries, non-root execution and UDP bind.
- Confirm that server-only secrets and client-only assets are excluded.
- Record exact build identity and artifact digest.
- Run local multi-client tests and a clean shutdown test.

### Gate B — one provider, one region, one match

- Choose a candidate only for a disposable prototype; this does not constitute production selection.
- Deploy the same immutable server artifact.
- Measure request-to-resource, process boot, application readiness, player connection, match completion and confirmed termination.
- Test UDP reachability from Windows, Android and iOS clients on real networks.
- Verify allocation binding, admission, heartbeat, drain and termination.
- Capture actual provider usage and invoice/billing dimensions.

### Gate C — cold-start and load profile

- Repeat cold starts enough times to report distributions, not a single best-case result.
- Benchmark realistic match size, map, bots (if enabled), network traffic and server tick workload.
- Test burst allocations, quota exhaustion, API timeouts, provider outage and orphan cleanup.
- Report p50/p95/p99 readiness and queue time.
- Compare zero warm capacity with a small capped buffer using measured player experience and cost.

### Gate D — provider decision

Choose a provider only after the following are documented:

- UE 5.8 Linux server compatibility and reproducible build;
- supported target regions and real player latency;
- cold-start and sustained performance;
- actual cost per completed match/player-hour from usage records;
- scale-to-zero semantics and all remaining minimum charges;
- egress, storage, logging, registry and control-plane costs;
- quotas, support response, security model and data-processing terms;
- operational workload and rollback/reconciliation behavior.

If no candidate meets the cost, latency and reliability gates, revise the product's launch regions or capacity policy rather than silently enabling player hosting.

## 15. Verification ledger

| Claim or component | Status |
|---|---|
| Existing PSZ server registry and heartbeat source | Inspected in Research 029 |
| Provider-neutral allocation/instance architecture | Proposed here; not implemented |
| Edgegap public pricing and runtime terms | Public pricing page inspected on 15 Dec 2026; account quote not obtained |
| Edgegap Unreal deployment guide | Public vendor guide inspected; UE 5.8 PSZ build not tested |
| AWS GameLift scale-to/from-zero documentation | Official AWS documentation inspected; PSZ integration not tested |
| AWS GameLift eligible network/billing FAQ | Official AWS FAQ inspected; exact region/instance eligibility not selected |
| PlayFab MPS Windows/Linux and scaling docs | Official Microsoft documentation inspected; PSZ integration not tested |
| PlayFab public pricing | Public page inspected; account-specific eligibility and exact production bill not verified |
| Agones lifecycle/autoscaling docs | Official project documentation inspected; cluster not deployed |
| UE 5.8 Linux Dedicated Server build | Not built or tested |
| Container image and registry | Not created |
| Provider account, payment method or quota | Not created/configured |
| Production deployment, live UDP test or load test | Not performed |
| Cost per PSZ match or monthly operating budget | Not established |
| Hosting provider selection | Not made |

## 16. Official and product references

1. Edgegap, public pricing: https://edgegap.com/resources/pricing
2. Edgegap, Unreal Engine deployment guide: https://edgegap.com/integration/unreal-engine
3. Amazon GameLift Servers, FAQ and billing behavior: https://aws.amazon.com/gamelift/servers/faqs/
4. Amazon GameLift Servers, instance pricing: https://aws.amazon.com/gamelift/servers/pricing/instance-pricing/
5. AWS, managed container fleets: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/fleets-intro-containers.html
6. AWS, scale fleets to/from zero: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/fleets_scale-to-from-zero.html
7. AWS, container fleet scaling: https://docs.aws.amazon.com/gameliftservers/latest/developerguide/containers-scaling.html
8. Microsoft PlayFab, Multiplayer Servers: https://learn.microsoft.com/en-us/gaming/playfab/features/multiplayer/servers/
9. Microsoft PlayFab, Dynamic Standby: https://learn.microsoft.com/en-us/xbox/playfab/multiplayer/servers/dynamic-standby
10. Microsoft, PlayFab pricing: https://developer.microsoft.com/en-us/games/products/playfab/pricing/
11. Agones, scheduling and autoscaling: https://agones.dev/site/docs/advanced/scheduling-and-autoscaling/
12. Agones, FleetAutoscaler specification: https://agones.dev/site/docs/reference/fleetautoscaler/
13. Agones, Game Server SDK lifecycle: https://agones.dev/site/docs/guides/client-sdks/
14. Epic Developer Community, Dedicated Server setup guide currently surfaced for UE 5.9: https://dev.epicgames.com/documentation/unreal-engine/setting-up-dedicated-servers-in-unreal-engine?lang=en-US

**Version caveat:** the surfaced Epic dedicated-server tutorial is explicitly labelled UE 5.9, not UE 5.8. It is used only as general background on the dedicated-server model, not as a verified UE 5.8 build procedure. UE 5.8 Linux toolchain, packaging, container and shutdown behavior must be checked against the exact pinned engine source and tested project.

---

**Conclusion:** the defensible first architecture is PSZ-owned matchmaking and allocation, a provider adapter, immutable UE 5.8 Dedicated Server artifacts, application-level readiness, strict admission, match-safe drain, confirmed termination and a default zero warm-server buffer. Edgegap Edge Cloud and AWS GameLift are the strongest initial managed candidates to prototype; PlayFab remains a candidate subject to standby economics and regional terms; Agones is deferred until operational scale justifies self-managed Kubernetes. No vendor is selected and no hosting has been deployed.
