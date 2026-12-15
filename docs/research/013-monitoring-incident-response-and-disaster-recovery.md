# Research 013 — Monitoring, Incident Response and Disaster Recovery

**Status:** Research/design only  
**Engine constraint:** Unreal Engine 5.8 remains fixed.  
**Scope:** PSZ backend, matchmaking/control plane, hosting-provider integration, Linux UE Dedicated Server workloads, PostgreSQL, and player-facing match outcomes.

## 1. Purpose and non-goals

This document defines the operational design PSZ should validate before a public online launch. It addresses detection, diagnosis, containment, recovery, and post-incident verification across the backend and match-hosting path.

It does **not** claim that monitoring, alerting, backups, failover, incident response, or disaster recovery are implemented. The current repository is a Node.js/PostgreSQL backend; it does not contain the UE project, a production hosting deployment, a production database, or a verified operational telemetry pipeline.

No cloud, monitoring vendor, paging provider, backup target, region topology, or on-call arrangement is selected here.

## 2. Reliability model and failure domains

Treat these as separate failure domains because one healthy component does not prove the others are healthy:

1. **Player/client:** client process, platform identity provider, client network.
2. **Match data plane:** one UE Dedicated Server process and its isolated workload/host.
3. **Hosting control plane:** provider API, fleet/placement service, allocation lifecycle, region capacity.
4. **PSZ backend control plane:** authentication, canonical accounts, party/matchmaking, reservations, admission, result ingestion.
5. **Persistence:** PostgreSQL primary, WAL/archive path, backup storage, schema/migration state.
6. **External dependencies:** Steam/EOS identity/session services, DNS, secrets/KMS, telemetry pipeline, payment/store services when introduced.
7. **Operations plane:** dashboards, alert delivery, deployment credentials, incident communication and runbooks.

A provider reporting a running instance is not proof that the UE process is ready. A server process reporting healthy is not proof that its match state is valid. A backend HTTP health endpoint is not proof that matchmaking, reservations, or result persistence work end-to-end.

## 3. Observability design

Use three complementary signal types:

- **Metrics:** numeric time-series for rates, counts, saturation, latency distributions and error ratios.
- **Logs:** structured records for discrete lifecycle events and diagnosis.
- **Traces:** correlated request paths across backend services and external calls.

OpenTelemetry describes traces, metrics and logs as distinct telemetry signals; it can provide a vendor-neutral instrumentation/export model, but adopting it does not itself provide storage, dashboards, alert routing, retention policy or operational ownership.  
Reference: https://opentelemetry.io/docs/concepts/signals/

### 3.1 Correlation identifiers

Generate and propagate opaque identifiers with explicit scope:

- `request_id`: one inbound API request.
- `account_id`: internal canonical account identifier; never a credential.
- `party_id`: matchmaking party.
- `match_id`: one logical match.
- `allocation_id`: one hosting allocation attempt.
- `server_instance_id`: one server process/workload incarnation.
- `build_id` and `protocol_version`: exact server/client compatibility identity.
- `result_id`: one immutable match-result submission.

Do not use Steam/EOS access tokens, session tokens, reservation secrets, HMAC keys, raw platform tickets, or full IP addresses as correlation identifiers. Avoid putting account IDs or match IDs into metric labels when their cardinality could grow without bound; use logs/traces for high-cardinality correlation.

### 3.2 Backend metrics

Instrument at minimum:

- API request rate, latency distribution, status/error class and route family.
- Authentication success/failure by provider and reason class (without raw credentials).
- Database connection-pool saturation, query latency, transaction failures, deadlocks and replication/backup status where applicable.
- Matchmaking queue depth, oldest wait, enqueue/dequeue rates, cancellation and timeout rates.
- Allocation requests, provider API latency/errors, allocation age, boot duration, readiness duration and orphan allocations.
- Reservation issuance, expiry, consumption, duplicate/replay rejection and admission failures.
- Match lifecycle counts by state and age of stuck transitions.
- Result submissions, validation failures, duplicate idempotency hits and persistence latency.
- Dependency health by provider/service, not only a single aggregate backend health bit.

### 3.3 Dedicated Server metrics

The future UE 5.8 server instrumentation should expose:

- Process uptime, boot phase, match state and authenticated readiness.
- Server frame/tick duration distributions and missed/over-budget frames.
- CPU, resident memory, allocation pressure and process restarts.
- Connections, packet/byte rates, packet loss where measurable, and disconnect/reconnect counts.
- Active players, admission rejects, reservation failures and server-side validation rejects.
- Match duration, end reason, result-finalization state and graceful-drain outcome.

Do not choose tick-rate, frame-time, ping, packet-loss or bandwidth alert thresholds from generic examples. Establish them using representative UE 5.8 builds and load/network-impairment tests.

### 3.4 Hosting-provider metrics

Provider-native metrics should complement application telemetry. For example, current Amazon GameLift documentation separates fleet/queue metrics from detailed server telemetry and lists server process health/abnormal terminations, active/available sessions, queue wait, tick timing, network and memory metrics. These are examples of the visibility a provider may expose, not evidence that PSZ has selected or integrated GameLift.  
References:
- https://docs.aws.amazon.com/gameliftservers/latest/developerguide/monitoring-overview.html
- https://docs.aws.amazon.com/gameliftservers/latest/developerguide/monitoring-cloudwatch.html

## 4. Health semantics and readiness

Maintain distinct states rather than one overloaded `healthy` boolean:

- **Process liveness:** process is executing and not irrecoverably wedged.
- **Startup complete:** required local initialization has completed.
- **Match readiness:** server has authenticated its workload identity, verified the allocation/match/build binding, loaded required content, bound its network endpoint, and can safely accept the assigned roster.
- **Match health:** active match is progressing and has not entered a terminal or unrecoverable state.
- **Provider health:** hosting API/fleet/region can accept and fulfill allocations.
- **Backend readiness:** required dependencies for a particular operation are available.
- **Persistence readiness:** database is writable and required consistency checks pass.

Kubernetes documents startup, liveness and readiness probes as different mechanisms; it also warns that incorrect liveness checks can cause cascading restarts under load. This is a design reference only: PSZ has not selected Kubernetes, and these semantics must be implemented using the actual hosting platform's lifecycle interface.  
Reference: https://kubernetes.io/docs/concepts/workloads/pods/probes/

A transient dependency outage should generally make only the affected operation unready, not automatically restart every process. Never make a liveness probe depend on a remote database or provider API if a temporary dependency outage could trigger mass restarts.

## 5. Alerting and operational objectives

Define service-level indicators (SLIs) before selecting service-level objectives (SLOs). Candidate SLIs:

- Successful authenticated API requests / eligible requests.
- Matchmaking requests receiving a valid outcome within the measured queue policy.
- Allocation-to-match-ready latency distribution.
- Reservation-to-server-admission success rate.
- Active-match server availability and unexpected termination rate.
- Match-result durable-commit success and latency.
- Database recoverability and backup/WAL freshness.
- Player-visible incident rate by platform and region.

Alert on user impact and actionable failure modes, not every isolated error. Use multi-window burn-rate alerts only after an SLO and error-budget policy are formally chosen. Group alerts by incident to avoid paging floods.

**No numeric SLO, paging threshold, RPO, RTO, queue-time guarantee, or availability promise is set in this research document.** These require product decisions, baseline measurements, provider contracts and an operational staffing model.

## 6. Incident severity and response lifecycle

Proposed severity model:

- **SEV-1:** broad inability to authenticate, matchmake, join or safely complete matches; confirmed compromise of production control plane; material integrity/privacy incident.
- **SEV-2:** major region/provider/database impairment, significant match failure rate, or persistent degradation affecting a substantial player cohort.
- **SEV-3:** limited feature/region degradation with a safe workaround and no broad match integrity impact.
- **SEV-4:** low-impact defect, isolated support issue, or non-urgent operational maintenance.

Severity is based on impact and risk, not merely the number of alerts.

Incident lifecycle:

1. Detect and create an incident record with start time, scope, affected services/regions/builds and known symptoms.
2. Assign an incident lead and technical owner; establish one authoritative status channel.
3. Stabilize first: stop unsafe deployments, disable only the affected operation, apply queue backpressure, or stop new allocations when necessary.
4. Preserve evidence: relevant structured logs, metrics, traces, deployment/build identifiers, provider events and audit records.
5. Contain compromised credentials/workloads; revoke narrowly scoped credentials and rotate affected secrets.
6. Recover using a documented runbook; verify user-visible functions and data consistency before reopening traffic.
7. Communicate impact and recovery status without exposing security-sensitive details.
8. Complete a blameless post-incident review with timeline, contributing factors, detection gaps, corrective actions, owners and due dates.

No 24/7 on-call coverage or incident-response team is currently established by the repository evidence.

## 7. Match lifecycle recovery and result integrity

A crashed or disconnected server must not silently produce a fabricated win, loss, reward or competitive rating change.

Recommended state handling:

- Every match has a durable backend-owned lifecycle state and version.
- Every allocation attempt has a unique ID and bounded lease/expiry.
- Server heartbeats are authenticated, match-bound, replay-protected and monotonic where feasible.
- Server termination, heartbeat expiry, provider interruption and backend outage are distinct recorded events.
- A match result is accepted only from the authorized server identity/allocation for that match and expected build/protocol.
- Result submission uses a stable idempotency key/result ID; retries must not grant duplicate rewards or apply duplicate rating changes.
- Validate roster, match state, terminal reason, score schema and expected state transition before committing.
- Persist the accepted result and all resulting reward/rating ledger changes in one database transaction or through a durable transactional-outbox workflow.
- Conflicting or incomplete results enter a review/reconciliation state; do not guess a winner.
- Keep an append-only audit trail for result acceptance, rejection, correction and administrative resolution.

If a match server dies mid-match, product policy must explicitly decide whether the match is voided, restarted, or reviewed. This document does not choose that competitive policy. No result-recovery worker or reconciliation service is implemented.

## 8. Failure scenarios and recovery policy

| Failure | Immediate containment | Recovery / integrity rule |
|---|---|---|
| One UE server crashes | Mark that allocation unavailable; stop new admissions | Reconcile match state; never infer a winner from missing heartbeat |
| Host/VM failure | Provider health check and allocation expiry | Replace capacity; affected match follows explicit interruption policy |
| Region impairment | Stop or reduce new placement in affected region | Place new matches elsewhere only when latency/roster policy permits; do not migrate live UDP sessions by assumption |
| Hosting API outage | Bounded allocation retries and queue backpressure | Keep existing healthy matches isolated; no player-hosted/P2P fallback |
| Backend API outage | Fail closed for new reservations/privileged actions | Existing matches may continue only if their already-issued admission and server authority remain valid under the defined offline policy |
| PostgreSQL primary outage | Stop writes that cannot be made durable; avoid accepting unverifiable results | Restore/promote according to tested database procedure; reconcile uncertain transactions using idempotency keys |
| Telemetry pipeline outage | Buffer bounded local telemetry where safe; expose telemetry degradation | Gameplay must not depend on the metrics/log exporter; preserve security/audit events through a separately designed durable path |
| Bad deployment/schema migration | Halt rollout; preserve current healthy capacity | Roll back compatible application/image; database rollback requires an explicitly tested migration strategy |
| Credential compromise | Revoke affected identity/key and isolate workload | Rotate secrets, audit use, reissue scoped credentials, investigate possible data access |
| DNS/identity-provider outage | Degrade affected login/join operations explicitly | Do not bypass identity verification or reuse stale credentials |

## 9. PostgreSQL backup and disaster recovery

PostgreSQL documents SQL dumps, filesystem-level backups, and continuous archiving as distinct backup approaches. Continuous archiving with WAL supports point-in-time recovery (PITR), but requires a valid base backup and an intact required WAL archive. Backup existence alone does not prove recoverability.  
References:
- https://www.postgresql.org/docs/current/backup.html
- https://www.postgresql.org/docs/current/continuous-archiving.html

Proposed production baseline to evaluate:

1. Encrypted backups stored outside the primary database host/account failure domain.
2. Explicit backup ownership, access control, retention, integrity checks and deletion policy.
3. WAL archiving/PITR if the chosen recovery objectives require it.
4. Separate protection for encryption keys and recovery credentials.
5. Monitoring for last successful backup, last archived WAL, archive lag, backup age, storage capacity and restore-test age.
6. Periodic restore into an isolated environment, followed by schema/application compatibility checks and data-integrity queries.
7. Documented failover and failback procedures; never promote a stale replica without understanding potential data loss.
8. A recovery decision log recording target time, selected backup/WAL timeline, operator approvals and validation results.

The current repository history mentions a logical backup script and a PostgreSQL 16 CI restore smoke test, but no production database, off-host encrypted backup, WAL/PITR setup, production restore drill or verified production RPO/RTO. A CI restore smoke test is not a production disaster-recovery exercise.

## 10. Regional and provider disaster recovery

Do not assume multi-region active-active is automatically safer. It introduces data consistency, identity/session, matchmaking, routing, cost and operational complexity.

Stage the design:

- **Stage A — single-region recovery:** documented backup/restore, provider outage behavior, queue backpressure, and ability to disable new matches safely.
- **Stage B — alternate-region placement:** only after measured latency policy, data residency/privacy review, provider capacity and backend dependency availability are verified.
- **Stage C — backend/database regional recovery:** only after tested replication/failover semantics, DNS/service discovery, credential scope and reconciliation are defined.

Do not migrate an active Dedicated Server match between regions unless a real implementation can preserve authoritative simulation state and network continuity; no such capability is established here. Default to completing healthy existing matches where possible and preventing new placements into an impaired region.

## 11. Runbook catalogue required before launch

At minimum, maintain versioned runbooks for:

- Authentication provider outage and credential-verification failure.
- Matchmaking queue growth and allocation-provider outage.
- UE Dedicated Server crash loop, stuck startup and failed readiness.
- Region/host impairment and capacity exhaustion.
- PostgreSQL primary failure, PITR restore and replica promotion.
- Suspected result duplication/corruption and reward-ledger reconciliation.
- Secret/key compromise and server identity revocation.
- Bad backend/server release, schema migration failure and rollback.
- Telemetry/alert delivery outage.
- Privacy/security incident evidence preservation and escalation.

Each runbook must specify: symptoms, impact checks, dashboards/queries, safe containment, exact operator permissions, rollback/recovery steps, validation checks, communication owner, escalation path and stop conditions. Commands must be tested in a non-production environment before being included as executable instructions.

## 12. Disaster-recovery exercises and acceptance gates

Before public launch, run controlled exercises with synthetic/test data:

- Kill a server process during startup, active play and result finalization.
- Simulate lost, delayed, duplicated and stale heartbeats.
- Interrupt provider API calls and force allocation timeouts/orphan cleanup.
- Disable a region's new placement while preserving unaffected regions.
- Stop telemetry export and confirm gameplay does not block on exporters.
- Restore PostgreSQL from backup and, if configured, to a selected PITR timestamp.
- Test recovery with missing/corrupt WAL and document the safe failure behavior.
- Replay duplicate result submissions and prove rewards/rating are applied at most once.
- Deploy a bad server/backend build and execute the documented rollback.
- Revoke a server credential and verify the compromised workload cannot rejoin.
- Measure actual recovery time and actual data loss against the approved RTO/RPO.

A gate passes only with recorded test inputs, timestamps, build/provider versions, observed outcome, data-integrity checks and corrective actions. A written plan without an executed drill is not evidence of recoverability.

## 13. Decisions intentionally left open

The following cannot be selected honestly from documentation alone:

- Monitoring/telemetry vendor and data residency.
- Log, metric and trace retention periods.
- Alert delivery and on-call coverage.
- Numeric SLIs/SLOs and paging thresholds.
- RPO/RTO for accounts, matchmaking, match results and telemetry (these may differ).
- Backup cadence, retention, encryption-key ownership and WAL archive target.
- Single-region versus multi-region launch topology.
- Whether active matches continue during backend/provider outages and for how long.
- Match interruption, void, restart and result-review policy.
- Exact UE 5.8 server health instrumentation and graceful-shutdown behavior.

Resolve these through product policy, legal/privacy review, hosting-provider evaluation, UE 5.8 prototypes and measured recovery exercises.

## 14. Implementation sequence after the required infrastructure exists

1. Add correlation IDs and structured redacted logs to backend request and match lifecycle paths.
2. Instrument backend metrics and database/queue/allocation/result lifecycle.
3. Add UE 5.8 server telemetry and authenticated lifecycle health endpoints.
4. Build dashboards and alert routing around agreed SLIs/SLOs.
5. Implement idempotent result persistence and stuck-match/allocation reconciliation.
6. Establish encrypted off-host database backups and PITR if required by approved RPO.
7. Write and rehearse incident/runbook procedures.
8. Execute restore, provider outage, region impairment, credential compromise and rollback exercises.
9. Publish only those availability/recovery commitments that have been measured and operationally supported.

**Conclusion:** PSZ should treat observability, result integrity and tested recovery as launch requirements, not as dashboard work added after launch. Until real UE 5.8 servers, production-like hosting and a production database exist, capacity, SLO, RPO/RTO and recovery claims remain unverified.
