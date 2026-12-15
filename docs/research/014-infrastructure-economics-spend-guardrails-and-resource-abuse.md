# Research 014 — Infrastructure Economics, Spend Guardrails and Abuse-Resistant Resource Allocation

**Status:** Research/design only  
**Engine constraint:** Unreal Engine 5.8 remains fixed.  
**Scope:** Official match hosting, matchmaking/allocation control plane, backend resource consumption, cloud billing, provider quotas, abuse prevention and unit economics.

## 1. Purpose and non-goals

This document defines how PSZ should prevent uncontrolled infrastructure consumption, attribute operating costs, estimate cost per match, and react safely to unusual demand or abuse.

The objective is not to promise a fixed hosting price before a real UE 5.8 Linux Dedicated Server exists. The objective is to make resource creation bounded, attributable, observable and reversible.

This is not a provider selection, budget approval, financial forecast, live pricing quote or implemented billing system. No hosting account, cloud budget, payment method, provider quota, spend alert, workload cap or allocation guard has been configured by this research.

## 2. Core economic model

PSZ must distinguish:

- **Committed capacity:** provisioned compute that may be billed whether or not a match is active.
- **Active match runtime:** time during which a server process is allocated to a match.
- **Startup and drain overhead:** boot, content initialization, readiness checks, result persistence and shutdown.
- **Shared platform overhead:** backend APIs, database, matchmaking, telemetry, logging, monitoring, control-plane services and support.
- **Network transfer:** client/server egress and any provider-specific ingress/egress charges.
- **Storage and artifacts:** database, backups, logs, crash dumps, build images, registries and retained telemetry.
- **Operational overhead:** orchestration, security services, support, incident response and engineering time.

A useful initial model is:

`total_monthly_cost = compute + network + storage + database + control_plane + telemetry + security + support + taxes_and_fees`

For a match-level estimate:

`match_cost = allocated_compute_runtime + match_attributable_network + variable_storage_and_service_costs + allocated_shared_overhead`

Do not divide the entire cloud invoice by the number of matches and call that a reliable unit cost without also reporting the measurement period, CCU, match duration, idle capacity, region, server build, traffic profile and allocation method.

## 3. Cost attribution and resource identity

Every billable workload should have stable metadata available to the extent supported by the provider:

- product: `psz`
- environment: `dev`, `test`, `staging`, `production`
- service: `dedicated-server`, `backend`, `database`, `telemetry`, etc.
- region and provider
- immutable build/image digest
- allocation ID and match ID where provider metadata supports it
- creation time, owner service and expiry/lease
- cost class: `match-runtime`, `warm-capacity`, `shared-platform`, `test`

Do not place player names, email addresses, platform IDs, IP addresses, authentication tokens or other personal/secrets data in cloud resource tags or billing metadata.

High-cardinality identifiers such as individual match IDs may be unsuitable as native billing tags or metrics dimensions. Maintain a secure internal allocation ledger that maps provider resource identifiers to PSZ allocation/match records, then reconcile provider usage exports against that ledger.

AWS documents cost allocation tags/categories, Cost Explorer, budgets and cost anomaly detection as separate cost-management capabilities. These are examples of useful billing controls, not a commitment to AWS.  
References:
- https://docs.aws.amazon.com/cost-management/latest/userguide/
- https://docs.aws.amazon.com/wellarchitected/latest/framework/cost01-bp01.html

## 4. Unit economics and benchmark requirements

Do not publish a cost-per-match number until the server workload and provider pricing inputs are measured.

For every benchmark cohort record:

- UE 5.8 server build ID and immutable artifact/image digest.
- Provider, region, instance/compute class and pricing model.
- Match format, maximum players, bots if any, map, duration and gameplay intensity.
- Actual server process runtime, including startup and shutdown.
- CPU, memory, network bytes/packets, frame/tick time and restarts.
- Idle/warm capacity and allocation utilization.
- Data transfer and provider billing dimensions.
- Number of completed, failed, interrupted and cancelled matches.

Report at least:

- cost per server-process minute;
- cost per completed match;
- cost per player-hour;
- compute utilization and idle-capacity ratio;
- startup/drain overhead per match;
- cost by region and match format;
- estimated monthly cost at multiple measured CCU/load profiles.

Use actual provider invoices or usage exports to reconcile estimates. Pricing calculators are planning tools, not proof of the eventual bill.

### 4.1 Match cost formula

A provider-neutral approximation:

`compute_match_cost = billable_compute_units × billable_runtime × effective_rate`

Then:

`fully_loaded_match_cost = compute_match_cost + network_cost + variable_platform_cost + allocated_shared_cost`

The exact billable unit and rounding rules are provider-specific. For example, current Amazon GameLift pricing documentation distinguishes managed EC2/container fleet compute and data transfer from Anywhere hosting session and connection-minute charges. AWS also documents per-instance-second billing with a one-minute minimum for GameLift instances in its FAQ. These details must be rechecked against the selected service, region, instance family and current contract before use in a forecast.  
References:
- https://docs.aws.amazon.com/gameliftservers/latest/developerguide/gamelift-intro-pricing.html
- https://aws.amazon.com/gamelift/servers/faqs/

## 5. Runtime guardrails — the primary spend controls

Billing dashboards are retrospective. PSZ must enforce hard operational bounds before creating billable resources.

### 5.1 Matchmaking and allocation limits

Proposed controls:

- Maximum active matches globally, per region and per environment.
- Maximum concurrent allocations per canonical account, party and trusted service principal.
- Per-account and per-network-origin request rate limits, with careful shared-network/NAT handling.
- Reservation issuance quotas, short expiry and single-use consumption.
- Allocation request idempotency to prevent retries from creating duplicate servers.
- Bounded allocation retry count, timeout and exponential backoff with jitter.
- Bounded matchmaking queue size and explicit overload response.
- Maximum server boot/readiness duration; terminate only the failed allocation after recording its state.
- Maximum match runtime and explicit extension policy.
- Lease/heartbeat expiry plus orphan-resource reconciliation.
- No allocation from unauthenticated, unverified or unauthorized callers.
- No public endpoint that lets a client choose arbitrary instance type, region, image, command, port range or runtime.

Rate limits and quotas must be enforced server-side. Client-side cooldowns are not security controls.

### 5.2 Global circuit breakers

The backend should expose narrowly scoped operational switches:

- pause new official match allocations;
- pause new allocations in one region/provider;
- cap new allocations to a reduced safe ceiling;
- disable one match format or high-cost feature;
- disable nonessential background jobs or expensive analytics;
- preserve existing healthy matches where safe and contractually possible.

A spend alarm should not automatically terminate every active server. Abrupt termination can destroy match state, interrupt players and corrupt result handling. Prefer stopping new allocations first, then drain or terminate only workloads that are demonstrably orphaned, invalid, over lease, or unsafe.

Any emergency override needs authenticated staff access, least privilege, an audit event, expiry/review and a documented rollback path.

## 6. Resource-abuse and economic-denial-of-service threats

Threats include:

1. **Allocation spam:** repeated match requests intended to create billable server processes.
2. **Retry amplification:** clients or backend workers retrying failed provider calls without idempotency/backoff.
3. **Reservation farming:** creating many unused reservations or holding slots without joining.
4. **Queue exhaustion:** flooding matchmaking with requests or parties that never complete.
5. **Server-startup abuse:** intentionally triggering expensive boot/cook/download paths.
6. **Long-lived idle sessions:** keeping servers allocated after players disconnect or a match becomes invalid.
7. **Credential abuse:** compromised service credentials issuing allocations or modifying limits.
8. **Provider API exhaustion:** excessive describe/list/create/delete calls or polling.
9. **Telemetry/logging abuse:** generating huge logs, traces, crash dumps or high-cardinality metrics.
10. **Storage exhaustion:** unbounded artifacts, replays, reports, backups or orphaned objects.
11. **Community-server boundary abuse:** community server owners attempting to consume official PSZ hosting quotas or use official credentials.
12. **Compromised account/device abuse:** one account or client fleet creating disproportionate load.

Mitigations must be layered: authenticated principals, account/party quotas, IP/network rate limits with NAT-aware fairness, provider-side quotas, idempotency, request validation, bounded payloads, leases, concurrency caps, spend alerts and human-reviewed escalation.

Do not treat a report or a single unusual usage spike as proof of cheating. Economic abuse controls should be deterministic where possible and should distinguish technical throttling from player sanctions.

## 7. Provider and orchestration quotas

Set explicit limits at multiple layers:

- Cloud account/service quotas and regional capacity quotas.
- Maximum fleet/cluster/namespace compute.
- Maximum instance or workload count.
- Maximum CPU/memory requests and limits per workload.
- Maximum concurrent match allocations in PSZ backend.
- Maximum provider API request rates and retry budgets.
- Maximum artifact, log, backup and crash-dump storage.
- Maximum retention and export volume for telemetry.
- Maximum spend authority and staff permissions.

If Kubernetes/Agones is selected, Kubernetes ResourceQuota can bound aggregate resource consumption within namespaces, while LimitRange can constrain per-object resource requests/limits. These controls do not by themselves cap the external cloud invoice, prevent all node-level contention, or replace PSZ application-level allocation quotas.  
References:
- https://kubernetes.io/docs/concepts/policy/resource-quotas/
- https://kubernetes.io/docs/concepts/policy/limit-range/

If a managed hosting provider is selected, inspect its actual account quotas, regional limits, allocation APIs, billing granularity, termination semantics and quota-increase process. Do not assume Kubernetes controls exist on a managed service.

## 8. Budgeting, anomaly detection and alert latency

Use multiple controls together:

- **Budget thresholds:** compare actual and forecast spend against approved limits.
- **Anomaly detection:** identify unusual service/account/tag/category spend.
- **Resource-level usage review:** identify which allocations or services caused the change.
- **Runtime guardrails:** prevent uncontrolled resource creation before billing data arrives.
- **Provider quotas:** limit maximum resource supply even if application logic fails.
- **Operational circuit breakers:** pause new spend-generating actions during investigation.

AWS documents Budgets and Cost Anomaly Detection as complementary capabilities. Its current documentation says Cost Anomaly Detection analyzes processed billing data approximately three times daily and detection can lag usage by up to 24 hours; newly created monitors may also need historical usage before detecting anomalies. Therefore, anomaly detection must never be PSZ's only emergency spend-control mechanism.  
References:
- https://docs.aws.amazon.com/cost-management/latest/userguide/getting-started-ad.html
- https://docs.aws.amazon.com/cost-management/latest/userguide/manage-ad.html
- https://docs.aws.amazon.com/wellarchitected/latest/framework/cost02-bp03.html

Budget thresholds and actions must be selected only after the owner approves a budget and understands the effects. Automatic account-level restrictions can affect unrelated services. Any automated action must be narrowly scoped, tested, logged and reversible.

## 9. Warm capacity versus scale-to-zero economics

Warm capacity reduces player wait and cold-start risk but incurs idle cost. Scale-to-zero reduces idle compute spend but can increase queue delay and cause bursty provider/API load.

Measure both modes using real UE 5.8 server startup distributions and realistic demand traces.

Track:

- idle warm server minutes;
- time from allocation request to authenticated match readiness;
- p50/p95/p99 startup latency;
- failed startup and abandoned allocation rates;
- queue wait and timeout rates;
- incremental cost of the warm buffer;
- player abandonment attributable to cold starts.

Do not set a permanent warm pool merely because it feels safer. Begin with a controlled prototype and compare actual wait-time improvement against idle spend. If a warm buffer is justified, bound it by region and time window and expire unused capacity.

## 10. Cost-aware placement without sacrificing competitive fairness

Placement can consider cost only after hard gameplay and fairness constraints are satisfied.

Priority order:

1. Region/latency eligibility and party constraints.
2. Server build/protocol compatibility and capacity.
3. Match quality and operational health.
4. Cost among otherwise acceptable placements.

Do not send players to a materially worse region solely because compute is cheaper. Do not split parties or silently relax latency limits to reduce hosting cost.

Record the placement decision inputs and selected region/provider for audit and cost analysis, without exposing sensitive player network data in billing tags.

## 11. Idle, orphan and failed-resource cleanup

Maintain a durable allocation ledger with state transitions such as:

`requested → provisioning → ready → assigned → active → draining → terminated`

Also represent terminal/error outcomes explicitly: `failed`, `expired`, `cancelled`, `orphaned`, `reconciliation_required`.

Cleanup design:

- Every allocation has an owner service, unique idempotency key, creation time and lease.
- Provider resource IDs are persisted as soon as available.
- Reconciliation compares backend allocation records with provider inventory.
- Unknown provider resources are quarantined for investigation before deletion if ownership cannot be proven.
- Known orphaned resources are terminated using provider-supported lifecycle APIs.
- Cleanup is idempotent and records the provider response.
- Never delete a healthy active match solely because one heartbeat is delayed; use bounded grace and independent state checks.
- Alert on orphan age/count, repeated cleanup failure and resource cost after logical match termination.

## 12. Community servers and cost isolation

Community-hosted servers and official PSZ servers are separate economic domains.

- Community owners pay for and operate their own community hosting unless a separately approved program says otherwise.
- Community server registration/listing must not allocate official PSZ compute.
- Community server credentials must not authorize official fleet operations.
- Community owners cannot change global allocation quotas, provider budgets or official match capacity.
- If a future paid/managed hosting offering is considered, it requires separate billing, abuse, refund, tax, support, legal and tenant-isolation research.

No community-hosting subsidy or paid hosting program is selected.

## 13. Spend governance and access control

Define roles with least privilege:

- **Read-only cost analyst:** billing/usage visibility, no resource mutation.
- **Operations operator:** bounded allocation pause/drain actions.
- **Infrastructure administrator:** provider quotas, IAM, fleet/cluster and budget configuration.
- **Finance/budget owner:** approve budget ceilings and commitments.
- **Break-glass administrator:** emergency access with strong authentication, time limit and audit.

Separate the ability to view cost, approve budget, create capacity, and delete resources. Require review for raising quotas, changing instance families, widening regions or increasing warm capacity.

Never put provider credentials in game clients, community server agents, public repositories, logs or client-visible configuration.

## 14. Required dashboards and review cadence

Operational dashboard:

- active allocations by state, provider, region and age;
- active match count and concurrent players;
- ready/idle capacity and warm buffer;
- failed/abandoned/orphaned allocations;
- provider API errors, throttles and retry volume;
- queue depth and wait distribution;
- server boot/readiness and runtime distributions.

Cost dashboard:

- actual and forecast spend by provider/service/region/environment;
- compute vs network vs storage vs shared-service cost;
- cost per server-minute, completed match and player-hour;
- warm-capacity idle ratio;
- cost by match format/build;
- top resources and anomalous changes;
- invoice/usage-export reconciliation variance.

Review cadence should include:
- automated operational guardrail checks continuously;
- daily review of unusual resource usage and allocation anomalies;
- periodic cost/unit-economics review after sufficient billing data accumulates;
- explicit approval before budget, quota, region or warm-capacity increases.

Exact cadence and owners remain product/operations decisions.

## 15. Acceptance tests before public launch

Use synthetic/test accounts and non-production provider resources:

1. Flood match allocation requests and prove global/per-account/party quotas hold.
2. Replay identical allocation requests and prove idempotency prevents duplicate servers.
3. Force provider timeouts and retries; verify bounded backoff and no retry storm.
4. Simulate provider throttling/quota exhaustion and verify queue backpressure.
5. Create expired reservations and verify unused capacity is reclaimed safely.
6. Kill backend workers mid-allocation and prove reconciliation recovers the state.
7. Leave orphan resources and prove detection/cleanup is bounded and auditable.
8. Trigger the allocation circuit breaker and verify new matches stop while healthy active matches are not indiscriminately killed.
9. Simulate a cost anomaly and verify alerts route to an owner; do not treat delayed billing alerts as real-time protection.
10. Generate high-cardinality telemetry/log traffic and verify storage/export caps.
11. Verify community server credentials cannot create official allocations.
12. Reconcile provider usage export/invoice data with PSZ allocation ledger and explain variance.
13. Verify quota/budget changes require authorized roles and leave audit records.
14. Test warm-buffer limits and scale-to-zero behavior against measured startup and queue outcomes.

A test passes only with recorded inputs, resource IDs, timestamps, provider/build versions, observed billable usage, cleanup result and audit evidence.

## 16. Decisions intentionally left open

The following remain unselected until real workload, provider and commercial data exist:

- Hosting provider and region set.
- Compute class and pricing model.
- Maximum active matches and per-account concurrency.
- Match runtime and reservation TTL.
- Budget ceilings and alert thresholds.
- Provider quota values and escalation contacts.
- Warm-buffer policy.
- Cost allocation method for shared services.
- Network egress assumptions and pricing.
- Log/telemetry retention and storage caps.
- Whether any community-hosting or managed-hosting product will exist.

No universal price per match, monthly operating budget, break-even player count or revenue target is asserted here.

## 17. Implementation sequence after hosting exists

1. Add durable allocation identity, leases, idempotency and orphan reconciliation.
2. Implement server-side account/party/global allocation quotas and request rate limits.
3. Add global and regional allocation circuit breakers with audited staff controls.
4. Configure provider-side account quotas and least-privilege IAM.
5. Add resource metadata and internal provider-resource-to-allocation mapping.
6. Export provider usage and invoices; reconcile them with the allocation ledger.
7. Add budgets, anomaly detection and owner-routed alerts.
8. Measure UE 5.8 startup, runtime, network and resource use under realistic match loads.
9. Publish cost per match/player-hour only after invoice-backed reconciliation.
10. Revisit warm capacity and provider choice using measured cost, latency, reliability and operational burden.

**Conclusion:** PSZ's first line of cost protection must be bounded server-side allocation and resource lifecycle controls. Cloud budgets and anomaly alerts are secondary detection and governance layers. No fixed hosting cost or capacity claim is defensible until real UE 5.8 server workloads and provider billing data have been measured.
