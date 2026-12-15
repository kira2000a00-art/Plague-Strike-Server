# Research 025 — Game Telemetry, Product Analytics, Privacy and Experimentation

**Project:** Plague-Strike Zombie (PSZ)  
**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Branch:** `research/steamworks-backend-scope-audit`  
**Status:** Research and architecture proposal; not an approved production implementation  
**Engine constraint:** Unreal Engine 5.8 remains pinned. This document does not claim that any UE client, Dedicated Server or mobile build has been compiled or tested.

## 1. Purpose

Define a proportionate analytics and telemetry architecture for a cross-platform competitive multiplayer game. The goal is to answer operational and product questions without turning every gameplay action into a permanent player profile.

The research covers:

- operational observability (metrics, logs and traces);
- gameplay/product event taxonomy and aggregate reporting;
- match, session, platform and build dimensions;
- data quality, event delivery, sampling and cardinality;
- privacy, purpose limitation, retention, access and deletion;
- controlled experiments and feature flags;
- separation from anti-cheat, moderation, sanctions, commerce and player-facing progression records;
- proposed rollout and acceptance criteria.

This is not a decision to purchase an analytics vendor or to collect every proposed event.

## 2. Explicit non-goals and invariants

1. Analytics is not the authority for match outcomes, player progression, entitlements, sanctions or account identity.
2. A metric anomaly, low skill estimate, unusual movement pattern or experiment assignment must never independently create a ban or other sanction.
3. Anti-cheat evidence belongs to the separately governed security/evidence system (Research 022); analytics may not silently become a shadow evidence archive.
4. Durable player-visible match history/statistics (Research 017) and progression/reward ledgers (Research 018) are product records, not disposable analytics events.
5. Purchase and refund truth belongs to provider-verified commerce records (Research 024), not client telemetry.
6. Notifications (Research 020), operational status (Research 021) and support/privacy workflows (Research 023) remain separate domains.
7. No advertising SDK, cross-app tracking, sale of player data, or third-party behavioral-advertising use is assumed or approved by this research.
8. Do not collect raw chat, voice, screenshots, full packet payloads, keystrokes, precise GPS, contact lists, advertising IDs or raw platform authentication tokens for product analytics.
9. A pseudonymous account identifier remains personal data where PSZ or a processor can link it back to an account.
10. UE 5.8, PC/mobile builds and actual game event instrumentation are not present in this backend repository; no implementation or runtime test is claimed.

## 3. Repository audit and verified current state

The branch was inspected at commit `be1f48d9ba36754303b1e67547058cbf8b45682b`.

### 3.1 Repository scope

- `README.md` describes this repository as the initial backend foundation for the community dedicated-server browser.
- `package.json` defines a Node.js/TypeScript service with scripts for type-check, build, tests, start, development, migrations and maintenance.
- Runtime dependencies currently include `jose` and `pg`; development dependencies include TypeScript, tsx and Node/PostgreSQL type definitions.
- The repository tree contains no Unreal `.uproject`, UE target, game-client source, telemetry SDK, analytics exporter, experiment/feature-flag service, event ingestion endpoint, event warehouse or analytics dashboard.
- The migration tree contains migrations 001–014. No analytics event, experiment assignment, telemetry consent/preference or event-retention schema was found in the inspected tree.

### 3.2 Existing backend capabilities relevant to telemetry

- `src/api-http-application.ts` composes the current HTTP API around Steam auth, sessions and account links; its CORS method allowlist is GET and POST.
- `src/postgres-api-runtime.ts` composes PostgreSQL stores, Steam ticket verification, session services, rate limiters and HTTP handlers.
- `src/session-service.ts` issues opaque random session tokens, stores token hashes, and provides session lookup/rotation/revocation behavior through a store contract.
- `src/steam-auth-service.ts` verifies a Steam proof before resolving/creating a canonical account and issuing a session.
- `src/contracts.ts` contains community server directory contracts, not gameplay analytics contracts.
- `migrations/011_canonical_accounts.sql` creates canonical account rows and uses restrictive foreign keys for identity/session records.
- `migrations/014_dedicated_server_registry.sql` stores official server instance metadata and heartbeat state.

### 3.3 Findings

The inspected backend does not currently provide analytics collection or experimentation. Existing authentication/session and dedicated-server metadata could eventually supply trusted context, but no analytics integration should be inferred from their presence.

No event volume, DAU/MAU, retention, conversion, crash rate, match duration, queue time or gameplay balance metric can be truthfully reported from this repository. No player analytics dataset was inspected.

## 4. Separate the three telemetry domains

### 4.1 Operational observability

Purpose: determine whether the backend, matchmaker, server fleet and platform integrations are healthy.

Signals:

- **Metrics:** request rate, error rate, latency distributions, queue depth, worker lag, server readiness, match allocation failures, heartbeat freshness, database pool saturation and provider error rates.
- **Logs:** bounded structured records for application decisions and failures; avoid secrets and unnecessary player payloads.
- **Traces:** sampled request/service spans for diagnosing cross-service latency and failures.

Operational telemetry should use service/environment/region/build dimensions where useful. High-cardinality player identifiers, raw IP addresses, session tokens, Steam tickets, admission grants and request bodies must not become default metric labels or trace attributes.

### 4.2 Product/gameplay analytics

Purpose: understand aggregate product health and game design outcomes.

Examples of questions:

- Do players complete onboarding?
- How long do matchmaking queues take by region and mode?
- What proportion of allocated matches start successfully?
- Are matches ending because of normal completion, timeout or server failure?
- Are particular maps or modes consistently abandoned?
- Do platform/build combinations have materially different crash or disconnect rates?
- Are players returning after an update?

Prefer aggregate cohorts and event counts over long-lived individual timelines. Event-level data should have a short, documented retention window and access restrictions.

### 4.3 Security and anti-cheat telemetry

Purpose: protect service integrity, investigate abuse and support sanctions under a controlled evidence process.

This domain has different access, evidentiary, retention and appeal requirements. Keep it in Research 022/security systems, not the general analytics warehouse. A dashboard may show aggregated security operational counts, but raw evidence and player-linked investigation records must not be copied into general product analytics.

## 5. Proposed event architecture

### 5.1 Trust boundaries

- The client may emit low-trust UX events such as menu views or tutorial-step impressions. These are not authoritative facts.
- The backend may emit trusted account, queue, allocation and API lifecycle events.
- The Dedicated Server may emit server-authoritative match lifecycle and outcome facts after validating them.
- Store providers remain authoritative for transaction verification and refund lifecycle (Research 024).
- Analytics consumers must not mutate gameplay state, entitlements, account sanctions or match results.

Client-originated event payloads must be schema-validated, bounded, rate-limited and explicitly marked with source trust. A client cannot declare that a kill, hit, win, reward grant or purchase occurred.

### 5.2 Event envelope

Illustrative envelope (not a current API contract):

```json
{
  "schema_version": 1,
  "event_id": "uuid",
  "event_name": "match.completed",
  "occurred_at": "2026-01-01T12:00:00Z",
  "received_at": "2026-01-01T12:00:02Z",
  "environment": "production",
  "source": "dedicated_server",
  "source_version": "1",
  "game_build": "build-id",
  "protocol_version": "protocol-id",
  "region": "europe",
  "mode": "biohazard",
  "match_id": "opaque-match-id",
  "attributes": {
    "duration_seconds": 842,
    "end_reason": "objective_completed"
  }
}
```

The example intentionally omits account IDs, IP addresses, Steam IDs, session tokens, device identifiers and free-form text. If a specific analysis genuinely requires a player-level join, use a purpose-specific pseudonymous key with access controls and a documented retention period; do not expose the canonical account ID to every analytics consumer.

### 5.3 Event schema rules

- Version event schemas; reject unknown required fields and oversized payloads.
- Use stable, bounded enums for event names, mode, region, platform, build channel and end reason.
- Use UTC timestamps and distinguish client occurrence time from trusted server receipt time.
- Define numeric ranges and units; reject NaN, infinity, negative durations and impossible counts.
- Do not allow arbitrary user-provided property names or unbounded strings.
- Do not put secrets, free-form chat, crash memory dumps or raw network packets into event attributes.
- Add an event owner, purpose, source-of-truth, trust level, retention class and deletion behavior to the event catalogue.
- Maintain compatibility rules for old clients and servers; do not silently reinterpret historical event fields.

## 6. Initial event catalogue proposal

The first release should answer operational questions before attempting deep behavioral analysis.

| Event | Authoritative source | Useful bounded fields | Primary purpose |
|---|---|---|---|
| `client.session_started` | Client, low trust | platform, build, app version | Launch funnel |
| `tutorial.step_completed` | Client, low trust | step enum, build | Onboarding completion |
| `queue.joined` | Matchmaking backend | mode, region, queue class | Queue demand |
| `queue.match_found` | Matchmaking backend | mode, region, wait bucket | Matchmaking latency |
| `server.allocation_failed` | Backend/orchestrator | provider, region, failure code | Reliability |
| `match.started` | Dedicated Server/backend | mode, map, build, roster size | Match-start reliability |
| `match.completed` | Dedicated Server | mode, map, duration bucket, end reason | Match outcomes |
| `match.aborted` | Dedicated Server/backend | failure class, phase | Incident diagnosis |
| `client.disconnect` | Client + server observation | platform, build, reason enum | Connectivity |
| `client.crashed` | Crash pipeline | platform, build, crash signature | Stability |
| `update.first_launch` | Client | platform, build, release channel | Release health |

Do not include a full roster or per-player kill/death history in the initial general analytics stream. Durable competitive statistics should be computed and stored by the authoritative match/statistics domain, then exposed to analytics only as appropriately minimized aggregates.

## 7. Data minimisation and privacy model

### 7.1 Purpose register

Every event family must map to one documented purpose, lawful basis assessment, data categories, recipients, retention schedule and user-facing notice. “Analytics” is not a blanket purpose for collecting unrelated identifiers.

### 7.2 Pseudonymisation

- Prefer aggregate counts and buckets when they answer the question.
- If player-level deduplication is necessary, use a dedicated analytics pseudonym derived with a separately managed key; do not reuse SteamID, email, session token or canonical account ID as the exposed analytics key.
- Keep the re-identification mapping outside the analytics store, with narrowly scoped access.
- Treat pseudonymised data as personal data where re-identification remains reasonably possible.
- Never describe hashing alone as anonymisation.

### 7.3 IP address, device and platform data

- Do not collect precise location for product analytics.
- Avoid retaining full IP addresses in the analytics event store. If security infrastructure requires IP processing, keep it in a separately controlled security log with its own purpose and retention.
- Use coarse platform/OS/device-class values only when needed to diagnose compatibility or performance.
- Do not collect advertising identifiers or link PSZ events to third-party app/site behavior under this design.
- Do not assume that a platform provider's analytics opt-out or device-level setting automatically controls PSZ's own collection. Document each data flow and applicable choice separately.

### 7.4 Children and age uncertainty

Do not infer a player's age from behavior or use analytics for behavioral advertising. Before launch, determine whether the game is directed to children or is likely to attract children in each target market and obtain qualified legal review of the applicable rules. If child-directed requirements apply, restrict player-level analytics and third-party processing accordingly.

## 8. Retention, deletion and access

Do not invent a universal retention period before the event catalogue and purposes are approved. Establish a retention register with separate classes:

- short-lived raw product events;
- aggregated product metrics;
- operational logs/traces;
- crash reports and diagnostic artifacts;
- security/anti-cheat evidence (separate governance);
- transaction/accounting records (Research 024).

For each class define maximum retention, deletion trigger, backup expiry behavior, processor deletion propagation and proof of completion. Aggregated data may be retained longer only where it is genuinely non-identifying and cannot reasonably be linked back to an individual.

A verified account-deletion request (Research 023) must propagate to every processor that holds player-linked analytics data. Where a data subject's deletion request applies, delete or irreversibly de-identify the applicable records; do not keep a hidden player-level analytics profile. If legal retention or a narrowly defined security exception applies, isolate the retained records, document the basis and restrict use.

Access model:

- product analysts: aggregate dashboards by default;
- engineers/on-call: operational diagnostics for assigned services;
- privacy/security owner: governed request and processor-deletion verification;
- raw event access: time-limited, approved, audited and purpose-specific;
- vendors/processors: documented contract, subprocessor and deletion obligations.

## 9. Experimentation and feature flags

A/B testing is optional and should not block launch.

### 9.1 Safe initial use

Use experiments for low-risk presentation or onboarding changes only after the game has sufficient traffic and a reliable event pipeline. Examples include menu layout or tutorial presentation. Avoid experiments that alter weapon damage, recoil, movement acceleration, hit registration, matchmaking fairness, paid prices, sanctions or competitive rules without explicit design approval and controlled competitive-integrity review.

### 9.2 Assignment model

- Assign by stable, purpose-specific pseudonymous account key when cross-session consistency is needed.
- Persist the assignment with experiment ID, variant, assignment timestamp, eligibility rule version and expiry.
- Ensure a player cannot receive conflicting variants across devices for the same account.
- Do not use SteamID or device advertising IDs as the experiment key in analytics exports.
- Keep experiment assignment separate from matchmaking rating, anti-cheat risk and sanction decisions.

### 9.3 Guardrails

- Pre-register the hypothesis, primary metric, guardrail metrics, audience, duration and stopping rule.
- Monitor crashes, disconnects, queue times, match completion and server errors as guardrails.
- Avoid repeated peeking and declaring a winner from noisy early results.
- Check sample-ratio mismatch, instrumentation changes, platform/build imbalance and novelty effects.
- Provide a kill switch and deterministic rollback.
- Never withhold privacy rights, support, account security or required safety functionality from a control group.

## 10. Delivery, storage and failure behavior

A future ingestion pipeline should use:

1. trusted source-specific event producers;
2. schema validation and bounded rate limits at ingress;
3. durable buffering only where loss would invalidate an agreed business requirement;
4. idempotency keyed by event ID;
5. bounded retry with backoff and dead-letter review;
6. event-time and ingestion-time handling for late arrivals;
7. aggregation jobs that produce versioned, reproducible metrics;
8. retention and deletion workers;
9. access-audited dashboards.

Analytics failure must not block login, matchmaking, match simulation, server admission, result authority or purchase verification. If the analytics endpoint is unavailable, clients should drop low-priority UX events or use a small bounded queue; never create an unbounded local disk backlog. Dedicated Servers should not stall gameplay waiting for an analytics acknowledgement.

## 11. Vendor and platform strategy

No analytics vendor is selected.

### 11.1 Candidate approaches

- **First-party minimal event pipeline:** strongest control over event semantics, retention and account deletion, but creates storage, query, dashboard and operational work.
- **Game analytics SaaS:** may accelerate funnels, retention and cohort analysis, but requires processor/DPA review, subprocessor review, data-location/transfer review, deletion API verification, SDK footprint and platform compatibility testing.
- **OpenTelemetry for operational observability:** useful vendor-neutral instrumentation for backend/service metrics, logs and traces; it is not a full gameplay product-analytics or experimentation platform.

### 11.2 Recommendation

Start with operational metrics and a small first-party event catalogue. Do not integrate a game analytics SDK until a concrete question cannot be answered with aggregate server/backend metrics and the privacy/processor review is complete. OpenTelemetry may be evaluated for backend observability separately from gameplay analytics.

### 11.3 UE 5.8 and platform gates

Before selecting any UE plugin/SDK, verify:

- exact UE 5.8 compatibility (not a claim based on UE 5.9 or latest documentation);
- Windows, Android and iOS packaging support;
- Linux Dedicated Server support or a documented server-side alternative;
- no dependency on client-only SDK code in server targets;
- data collection controls, consent/opt-out behavior where applicable, deletion APIs and privacy manifests;
- offline behavior, memory/CPU/network overhead and crash impact;
- no accidental collection of Steam/EOS auth tokens, device identifiers or platform-only data unavailable on other platforms.

## 12. Operational metrics and dashboards

Initial operational dashboard candidates:

- API request rate, error rate and p50/p95/p99 latency;
- authentication/provider verification failure rate;
- active sessions and session issuance/revocation outcomes;
- match queue depth and wait-time percentiles by region/mode;
- allocation success/failure and server-ready latency;
- Dedicated Server heartbeat age and unhealthy instance count;
- match start/completion/abort rates;
- database pool saturation, query latency and migration/readiness failures;
- event ingestion accepted/rejected/dropped counts and pipeline lag.

Use bounded labels. Do not label every time series by account ID, match ID, IP, session ID or arbitrary map/user string. Monitor event volume/cost and sampling changes so telemetry cannot become a denial-of-service or runaway-billing vector.

## 13. Proposed data model (not a migration)

Possible logical entities, only if first-party analytics is approved:

- `analytics_event_catalogue`: event schema, owner, purpose, trust source, retention class and version;
- `analytics_ingest_receipts`: idempotency receipt and validation outcome, with short retention;
- `analytics_experiment_definitions`: hypothesis, eligibility, variants, metrics, guardrails, schedule and status;
- `analytics_experiment_assignments`: pseudonymous subject key, experiment, variant, assignment version and expiry;
- `analytics_deletion_jobs`: request reference, processor target, state, retry count and completion evidence.

Avoid storing raw events in the transactional account database by default. Keep operational account/session tables separate from analytical storage and access roles.

## 14. Security and abuse controls

- Authenticate server-to-server producers; client events remain untrusted.
- Enforce per-account, per-session, per-IP/network and per-server ingestion budgets without exposing identifiers in aggregate dashboards.
- Reject spoofed source names and client attempts to submit server-authoritative event types.
- Validate event timestamp skew and reject future-dated or implausibly old events according to a documented tolerance.
- Cap payload size, property count, string length, nesting depth and event frequency.
- Prevent high-cardinality attacks through strict enums and allowlisted dimensions.
- Encrypt data in transit and at rest; separate keys for pseudonym generation.
- Restrict raw event exports and log every access.
- Ensure analytics vendor credentials and write keys are not privileged backend secrets.
- Do not expose private analytics queries or player-level data to community server owners.

## 15. Acceptance and verification matrix

Before production analytics launch, require:

- event catalogue review and owner/purpose assigned for every event;
- source-trust validation tests (client cannot forge match completion, kill, reward or purchase);
- schema-version and malformed-payload tests;
- duplicate delivery/idempotency and out-of-order event tests;
- rate-limit, payload-size, cardinality and timestamp-skew tests;
- analytics outage tests proving gameplay/login/matchmaking continue;
- sampling and late-arrival reproducibility tests;
- deletion propagation tests across primary store, warehouse, processors and backups;
- access-control and audit-log tests for raw data/export;
- experiment assignment consistency, sample-ratio and kill-switch tests;
- privacy notice, platform disclosure and SDK manifest review;
- Windows, Android, iOS and Linux Dedicated Server compatibility/performance tests.

Every verification result must be labelled as official documentation, source-inspected, locally tested, provider-tested or not yet tested. This repository-only audit cannot satisfy UE/platform acceptance tests.

## 16. Implementation sequence

1. Define questions and a small metric/event catalogue; do not start with a vendor SDK.
2. Add service-level operational metrics with bounded dimensions and no player identifiers.
3. Add server/backend authoritative match lifecycle counters and reliability metrics.
4. Decide whether product event-level analytics is necessary; document lawful basis, notice, data categories, processor and retention.
5. Prototype event validation and bounded ingestion in a non-production environment.
6. Add deletion propagation and audit controls before retaining player-linked event data.
7. Add aggregate dashboards and data-quality checks.
8. Consider experiments only after reliable instrumentation and competitive guardrails exist.
9. Evaluate vendors only against the approved event catalogue, UE 5.8/platform matrix and deletion requirements.
10. Reassess data collection, retention, processor list and cost after each major release.

## 17. Open decisions

- Whether PSZ needs event-level gameplay analytics at all for launch.
- Which operational metrics are required for the first live service.
- Whether to operate first-party event storage or use a processor.
- Exact lawful basis, notice and any opt-in/opt-out controls by jurisdiction/platform.
- Event-level and aggregated retention periods.
- Whether any player-level cohort analysis is necessary and who may access it.
- Whether A/B testing is permitted for gameplay balance and under what competitive governance.
- Whether crash reporting uses a separate processor and what payload redaction is required.
- Data residency, international transfer and subprocessor requirements.
- Budget limits and ingestion volume ceilings.

## 18. Findings and recommendations

1. The inspected backend is not an analytics platform and currently exposes no product analytics or experimentation capability.
2. Start with backend/server operational metrics; they have direct reliability value and can be designed with bounded dimensions.
3. Keep client telemetry low-trust and low-priority. Only the backend/Dedicated Server may authoritatively report match lifecycle facts.
4. Keep anti-cheat evidence, moderation cases, commerce, progression and player-facing competitive records in their own authoritative domains.
5. Prefer aggregate metrics. Use pseudonymous player-level data only when a documented question requires it and with short retention and strict access.
6. Do not select or integrate a game analytics SDK until UE 5.8, Windows/Android/iOS/Linux server compatibility, privacy, processor, deletion and cost gates are verified.
7. A/B testing is not a launch prerequisite and must not compromise competitive fairness or required player protections.

## 19. Implementation boundary

This research change is documentation only. It must not:

- add or alter runtime source files;
- add migrations, event ingestion routes, workers, dashboards or experiments;
- install an analytics SDK or choose a vendor;
- create tracking identifiers, player profiles or advertising integrations;
- collect or export player analytics data;
- change gameplay balance, matchmaking, sanctions, progression or commerce;
- claim UE 5.8 or Windows/Android/iOS/Linux Dedicated Server compatibility has been tested;
- change the pinned engine version.

## 20. Sources

Official primary references consulted:

1. European Union, GDPR Regulation (EU) 2016/679, Articles 5, 24 and 25: https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng/
2. European Data Protection Board, Data Protection by Design and by Default — Guidelines at a Glance (February 2026): https://www.edpb.europa.eu/system/files_en?file=2026-11%2Fedpb-guidelines-at-a-glance-gdpr-data-protection-design-default_en.pdf
3. Apple, App Privacy Details: https://developer.apple.com/app-store/app-privacy-details/
4. Apple, User Privacy and Data Use / privacy manifests / App Tracking Transparency: https://developer.apple.com/support/user-privacy-and-data-use/
5. OpenTelemetry, Semantic Conventions: https://opentelemetry.io/docs/specs/otel/semantic-conventions/
6. OpenTelemetry Collector, processors: https://opentelemetry.io/docs/collector/components/processor/
7. OpenTelemetry Collector, transforming telemetry: https://opentelemetry.io/docs/collector/transforming-telemetry/
8. OpenTelemetry Collector, overview and security: https://opentelemetry.io/docs/collector/
9. Google Analytics, data retention controls: https://support.google.com/analytics/answer/7667196
10. Firebase Analytics, configure data collection and permanently deactivate collection: https://firebase.google.com/docs/analytics/ios/configure-data-collection

### Source interpretation notes

- GDPR obligations depend on the actual controller, processing purposes, data subjects and jurisdictions; this document is not a legal determination.
- Pseudonymisation does not automatically make data anonymous or outside privacy law.
- Apple privacy disclosures must reflect the app and all third-party SDK behavior in the shipped build; this document does not constitute a completed App Privacy questionnaire.
- OpenTelemetry is an observability framework and collector, not a turnkey game product analytics or A/B experimentation system.
- Vendor feature lists and SDK support change; verify exact contract, subprocessors, retention, deletion, data location and UE 5.8 platform support before adoption.

---

**Verification label:** source-inspected / research-only. No analytics pipeline, SDK, event schema, migration, experiment, dashboard, player telemetry collection or provider integration was implemented or tested by this document.
