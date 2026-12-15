# Research 021 — Game News, Announcements, Maintenance Windows and Service Status

**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Research branch:** `research/steamworks-backend-scope-audit`  
**Status:** Research/design only; no production implementation  
**Pinned engine context:** Unreal Engine 5.8 remains the project target. This document concerns backend, publishing and operations boundaries; it does not change the engine or platform decisions.

## 1. Executive summary

Plague-Strike Zombie needs a reliable way to tell players what is happening to the product without conflating four different kinds of communication:

1. **Game news and editorial announcements** — new modes, maps, events, patch notes, development updates and community notices.
2. **Planned maintenance notices** — a scheduled service interruption or degraded capability, with a time window, affected services and subsequent outcome.
3. **Unplanned incident and service-status updates** — an active outage or degradation, its verified player impact, progress updates and resolution.
4. **Personal player notifications** — account-specific or player-specific events such as social activity, reward grants or inbox items. This is the separate scope of Research 020, not a reason to turn the public news system into a notification inbox.

These channels have different audiences, urgency, retention, authorization and delivery expectations. They should share a small amount of publishing infrastructure only where that does not blur their semantics.

**Recommended direction:**

- Use Steamworks Events and Announcements as the primary Steam-native editorial distribution channel. Valve documents that it requires no game integration, supports scheduled events and localized text/images, and distributes posts across Steam surfaces. Steam also generates a per-game RSS feed.
- Treat Steam's `ISteamNews/GetNewsForApp` as a read/integration surface, not as a verified publisher-write API. Do not put a Steam publisher Web API key in a game client.
- Keep PSZ-owned operational status authoritative for the health of PSZ services. Cloud-provider health is an input to incident investigation, not a substitute for measuring the player-visible PSZ service.
- Build a minimal public status capability before building a general-purpose content-management system: service components, current state, incident timeline, planned maintenance windows, history and a read-only public endpoint/page.
- Do not make a custom in-game news feed, CMS, public status page, email campaign system, push campaign system or Steam publishing automation a launch dependency until a concrete requirement justifies it.
- Keep planned maintenance, public incidents, editorial announcements and personal notifications as separate domain records and authorization paths.

The existing backend has no inspected news/announcement CMS, service-status incident store, maintenance-window API or public status publishing service. It does have a read-only community-server directory status endpoint and process/database health endpoints; neither represents global PSZ service health.

## 2. Scope and non-goals

### In scope

- Editorial news and patch-note publication.
- Steam announcement distribution and Steam news consumption boundaries.
- Public operational status for PSZ-owned services.
- Planned maintenance scheduling, player impact and lifecycle.
- Unplanned incident updates, history and post-incident records.
- Localization, accessibility, time zones and content safety.
- Read-only public status delivery and possible in-game presentation.
- Administrative authorization, auditability, idempotency and failure behavior.
- Relationship to Research 020 notifications and Research 021 release-manifest policy.

### Explicitly out of scope

- Player-to-player chat, DMs, friends, party invitations or social notifications.
- Match-ready messages and gameplay-critical real-time traffic.
- Personal notification inbox, device push registration or push delivery; see Research 020.
- A marketing CRM, mailing list, newsletter subscription service or advertising platform.
- A full website/CMS implementation, visual design or translation vendor selection.
- Automatic publication of a patch note merely because a build was uploaded or a store rollout began.
- A promise that every Steam announcement can be created through a public write API. No such write API has been established by the reviewed evidence.
- Automatic global sanctions, account restrictions or match admission decisions from a status/news record.
- Selection of a hosting provider or a cloud vendor.
- Any change to UE 5.8, Windows/Android/iOS targets, Steam identity preference, Dedicated Server authority or the selected research branch.

## 3. Communication taxonomy and authority

| Record type | Primary purpose | Authority | Expected audience | Typical urgency |
| --- | --- | --- | --- | --- |
| Editorial announcement | Explain product news or planned game content | Authorized PSZ publisher/editor | Public or game followers | Low to medium |
| Patch notes | Explain changes in a released/available build | Release owner, backed by verified release manifest | Owners and players of the affected version | Medium |
| Planned maintenance | Give advance notice of a scheduled service interruption | Operations owner | Players likely to be affected | Medium to high |
| Active incident | Report a verified player-facing service problem | Incident commander / authorized operations staff | Affected players and public | High |
| Status component update | Publish the current operational state of a PSZ service | Operations monitoring plus authorized human control | Public status readers | High |
| Personal notification | Tell one player about a personal event | Owning domain service, via Research 020 event pipeline | One player/account or a defined recipient set | Depends on event |

A record's category must not be inferred from its title or delivery surface. For example, a Steam post titled “Servers are down” is still an editorially published announcement unless it is linked to a verified incident record and its lifecycle. A public status update should not silently become a personal push notification.

### Authority rules

- The service that owns a fact remains the source of truth for that fact. Release tooling owns build availability; matchmaking owns queue state; the hosting control plane owns instance allocation state; PSZ operations owns the incident record.
- An editor may draft an incident update but must not independently declare a component operational if the monitoring/operations evidence contradicts it.
- A provider outage does not automatically mean the whole game is unavailable. Record which PSZ capability and player cohort are affected.
- A successful cloud-provider health check does not prove PSZ is healthy. The reverse is also true: a provider status page reporting an incident does not prove every PSZ region or feature is affected.
- The public status surface is a derived, deliberately simplified projection of internal operational facts. It must not expose infrastructure identifiers, credentials, IP addresses, player data, security evidence or sensitive topology.

## 4. Steamworks publishing and consumption audit

### 4.1 Events and Announcements

Valve's Steamworks documentation describes Events and Announcements as a publisher-facing tool for communicating game news, live events and updates. Valve explicitly states that no game integration is required. Posts can be surfaced on the Steam store page, community hub, Library detail/home surfaces and activity feeds; Steam also creates an RSS feed for each game. The publisher account must have the appropriate product/publisher permissions, or qualifying Community Hub administrator/officer permissions. [1]

The Steamworks editor supports categories/subcategories, rich formatting, images and video embeds, drafts, start/end dates and staging an event for a future publication time. Valve documents full localization of text fields and images; when a translation is absent, Steam falls back to English. [1]

**Implication for PSZ:** use the Steamworks publishing interface as the initial editorial workflow. This avoids building a custom authoring and distribution system solely to publish content that Steam already distributes natively.

Steam's localization is not a substitute for PSZ's own localization strategy on Android/iOS or a future PSZ website. Steam localization only governs the Steam announcement presentation.

### 4.2 Steam News Web API

Valve documents `ISteamNews/GetNewsForApp/v2/` as a GET endpoint that retrieves news for an AppID. The Steamworks Web API reference also lists `GetNewsForAppAuthed`, which requires a publisher authentication key. The reviewed reference describes news retrieval; it does not establish a general publisher write endpoint for creating or editing announcements. [2]

**Security and product boundary:**

- A publisher key is a server-side secret. It must never be embedded in Windows, Android or iOS clients, a public website bundle, a public repository or a Dedicated Server image.
- If PSZ later consumes Steam news server-side, the backend should call the documented read endpoint from a controlled integration, validate the response and cache a bounded public projection.
- The game client should not be trusted to supply arbitrary AppIDs, external content URLs or publisher credentials.
- Do not make Steam news retrieval a hard dependency for login, matchmaking, server admission or gameplay.
- If the Steam news API is unavailable, cached public editorial content may remain visible; operational status must continue to be served from PSZ's own status authority.

### 4.3 RSS

Valve says it automatically generates an RSS feed for each game and explicitly describes using it to surface announcements on a developer's own site or social channels. [1]

RSS is a useful low-cost syndication option for editorial posts. It is not an authoritative operational status API and should not be parsed as the only source of active maintenance or incident state. The Steamworks documentation also warns through its event taxonomy and visibility behavior that content categories affect where posts appear; PSZ should select categories carefully rather than treating every operational notice as a generic marketing post. [1]

### 4.4 What Steam does not replace

Steam announcements do not replace:

- PSZ status for mobile clients or players who are not currently browsing Steam;
- a status record with component-level current state and incident history;
- a verified maintenance schedule tied to actual PSZ services;
- the PSZ player notification inbox from Research 020;
- backend-controlled localization outside Steam;
- a release manifest or server/client compatibility gate.

Steam is a distribution surface, not the canonical operational database.

## 5. Existing backend repository audit

The inspected branch is `research/steamworks-backend-scope-audit`, at the time of inspection. The source audit covered the actual source tree, router composition, package scripts, README, migrations and relevant handler modules.

### 5.1 Existing routes and health semantics

The current unified application router exposes:

- `GET /health/live` — process liveness only;
- `GET /health/ready` — readiness based on the injected readiness check, currently PostgreSQL `SELECT 1`;
- Steam authentication, session and account-link route families.

The current public directory handler separately exposes:

- `GET /v1/servers` — community server directory snapshot;
- `GET /v1/servers/status` — status of the community server directory snapshot, including availability, last successful update, stale and truncated flags.

The directory status endpoint is explicitly about the directory data source/snapshot. It is not a global PSZ service-status endpoint and must not be relabelled as one.

### 5.2 Missing inspected capabilities

The inspected `src/` tree and migrations 001–014 contain no dedicated implementation for:

- editorial announcements, drafts, publication or content scheduling;
- patch-note records or a release-to-announcement binding;
- service components or public component state;
- incident records, incident updates or post-incident reports;
- planned maintenance windows;
- status-page subscriptions or status polling API;
- content localization catalogue or translation workflow;
- announcement moderation/editor roles or publishing audit trail;
- a CMS, Steam announcement write adapter or Steam RSS ingestion worker.

The `package.json` has typecheck, test, build, start, dev, migrate and explicit maintenance CLI scripts. It does not declare a news/status worker or publishing job. The current router composition does not mount announcement, maintenance-window or incident handlers.

This is a repository source audit, not a claim about any external dashboard or provider account. No live production deployment, cloud account, Steamworks partner dashboard or external website was inspected.

### 5.3 Existing code that must not be confused with this scope

- `/health/live` and `/health/ready` are machine health probes, not player-facing status.
- `/v1/servers/status` reports the community directory snapshot, not official matchmaking, authentication, player sessions or all regions.
- `src/maintenance.ts` and `src/postgres-maintenance.ts` perform explicit bounded PostgreSQL retention cleanup. This is database housekeeping, not a player-visible maintenance scheduler.
- The dedicated-server registry tracks server registration/lifecycle data; it is not a service-component status page.
- Research 020's proposed notification inbox/outbox is not present in the inspected runtime and remains a separate research design.

## 6. PSZ-owned public service-status model

### 6.1 Service components

A public status page should expose a small, stable list of player-understandable components, not internal microservices or provider resources.

Candidate component vocabulary (not yet approved):

| Public component | Meaning to players | Internal systems that may contribute |
| --- | --- | --- |
| Game login | Ability to authenticate and establish a PSZ session | Auth API, identity provider verification, session store |
| Matchmaking | Ability to enter and form official matches | Queue/matchmaker, allocation control plane |
| Official game servers | Ability to join and play official matches | Hosting provider, Dedicated Server fleet, admission |
| Community server browser | Ability to browse community-hosted servers | Directory refresh, snapshot storage, query provider |
| Player progression | Ability to receive and read progression/statistics | Match-result processing, ledger and projections |
| Social features | Friends, parties and invitations, if/when implemented | Social graph and platform adapters |
| Website and support | Ability to read public information and contact support | Static site, support tooling |

Do not publish a component before it exists and has an agreed operational owner. A component list should be versioned and stable; internal services may change without forcing public taxonomy churn.

### 6.2 Public component states

Recommended minimal state vocabulary:

- `operational` — no known material player-facing impact;
- `degraded_performance` — available but materially slower or less reliable;
- `partial_outage` — a defined subset of capability, region, platform or player cohort is unavailable;
- `major_outage` — the component is broadly unavailable;
- `under_maintenance` — planned work is actively affecting the component.

A public state is not a substitute for internal severity. Internal incident severity can include business impact, security sensitivity and response priority; public labels should be understandable and avoid leaking sensitive detail.

Do not use `operational` to mean “no alert fired”. It should mean that the relevant service-level checks and recent player-facing evidence support that state. Where telemetry is missing or stale, the internal state should be `unknown`/unverified; the public page should not falsely claim operational health.

### 6.3 Incident lifecycle

Proposed lifecycle:

1. `detected` — an alert, support signal or operator observation is being assessed.
2. `investigating` — a real player-facing impact is suspected or confirmed and an owner is assigned.
3. `identified` — the likely cause or affected boundary is understood sufficiently to communicate.
4. `monitoring` — a mitigation or fix is deployed and recovery is being verified.
5. `resolved` — service behavior is restored and the incident is closed.
6. `postmortem_published` — optional public follow-up is published after review.

A false alarm or duplicate may be marked `cancelled`/merged in the internal record; do not erase the audit history. A public incident may be updated without changing its status when new facts materially affect player guidance.

Every transition should record actor, timestamp, prior state, new state, reason code and the public text version. Status changes should be idempotent and ordered by server-side sequence/version, not by client clock.

### 6.4 Incident update content

Each public update should answer, where known:

- What player-facing capability is affected?
- Which regions/platforms or cohorts are affected?
- What can players currently do or not do?
- When was this information last verified?
- Is there a safe workaround?
- What is the next update expectation, if one can be responsibly stated?

Do not publish speculative root cause, sensitive security details, internal hostnames, exact network topology, player identifiers, raw logs or unverified restoration ETAs. If the cause is not known, say that investigation continues rather than inventing a cause.

### 6.5 Planned maintenance

A maintenance record should contain:

- immutable maintenance ID;
- affected public components and optional region/platform scope;
- start and end timestamps in UTC;
- display timezone handling at the client;
- status: `scheduled`, `in_progress`, `completed`, `cancelled`, or `delayed`;
- expected player impact and whether active matches may be affected;
- approved public description and optional player action;
- owner/approver and audit timestamps;
- links to incident record(s) if work causes an unplanned incident.

The scheduled window is a forecast, not a guarantee. If work exceeds the window, the record must be updated to `delayed` or `in_progress` with a revised estimate only when operations can support it. When the work ends, record the actual completion time separately from the original planned end.

A planned maintenance event must not be used to hide an unplanned outage. If an unexpected incident occurs during a maintenance window, create/link an incident and preserve both histories.

### 6.6 Status history and retention

- Keep an append-only timeline of state changes and public updates.
- Preserve the final incident summary and actual maintenance completion.
- Define retention for internal diagnostics separately from public status history.
- Do not silently rewrite old incident messages; use corrected/superseding updates with an audit trail.
- A status endpoint should return the current snapshot plus stable incident IDs and a bounded history page, not an unbounded event stream.
- Public history must be privacy-minimized and must not include internal security investigations unless a separate reviewed disclosure is approved.

No retention period is selected in this research.

## 7. Editorial content and patch-note model

### 7.1 Editorial lifecycle

Proposed lifecycle:

`draft → review → approved → scheduled → published → archived`

Additional transitions:

- `rejected` — not approved for publication;
- `cancelled` — scheduled item withdrawn before publication;
- `corrected` — a published post has a visible correction/superseding version.

Publication must be an explicit action by an authorized publisher. Uploading a build, merging a pull request, starting a staged rollout or changing a backend release manifest must not silently publish an announcement.

### 7.2 Content categories

Candidate categories:

- `major_update`;
- `patch_notes`;
- `game_event`;
- `development_update`;
- `community_announcement`;
- `known_issue`;
- `maintenance_notice` (a projection/link to a maintenance record, not a duplicate independent schedule);
- `incident_notice` (a projection/link to an incident record, not a duplicate independent incident).

The final two should be generated from their authoritative operational records or linked with a strict consistency rule. Editors should not independently maintain conflicting copies of maintenance times or incident state.

### 7.3 Patch notes and release provenance

Patch notes should bind to a verified release identity, not only a free-form version string. Research 021 release policy separates user-facing version, platform build ID, server build/image digest, gameplay protocol and backend contract. A patch-note post should therefore optionally reference the immutable release-manifest ID and list affected platforms/builds.

Recommended gates:

- Draft can be prepared before a release.
- “Available now” can be published only after the release owner confirms the relevant platform distribution is actually available to the intended audience.
- A staged mobile rollout is not equivalent to 100% availability. Apple's phased release documentation states a seven-day progression for automatic updates and notes that users may manually download the update during the phase. [3]
- Do not imply that every player has received an update when only a rollout has started.
- A server-side compatibility or emergency disablement notice should use operational status/incident communication as well as patch notes when the player impact warrants it.

### 7.4 Content fields

Proposed editorial record fields:

- `content_id` — immutable ID;
- `content_type` and `category`;
- `status`;
- `created_at`, `updated_at`, `scheduled_at`, `published_at`, `archived_at`;
- `author_account_id`, `reviewer_account_id`, `publisher_account_id`;
- `title`, `summary`, `body`, `hero_asset_ref`;
- `locale` and per-locale translation state;
- `canonical_release_manifest_id` where applicable;
- `external_distribution_refs` such as Steam event/news identifier and public URL;
- `revision` and audit history.

Do not store a second canonical copy of Steam's content if the Steam post is the only source and PSZ has no other surface to render. If PSZ must display the same item in-game or on its own website, define an explicit canonical ownership model first: PSZ-owned content syndicated to Steam, or Steam-owned content imported into PSZ. Avoid bidirectional editing.

## 8. Localization, dates and accessibility

The project targets Windows PC, Android and iOS. A communication system must not assume Steam's language selection exists on mobile.

Recommended behavior:

- Store a canonical content ID and one or more locale variants.
- Resolve locale using the platform/game language preference, then a documented fallback chain.
- Expose the chosen locale and fallback status in the response for diagnostics.
- Do not mix two languages in one rendered notice because only some fields were translated.
- Keep source and translation revisions linked; when source changes materially, mark translations stale until reviewed.
- Use ISO 8601 UTC timestamps in APIs. Convert to the user's local timezone only in presentation.
- Display timezone explicitly for maintenance windows and avoid ambiguous date formats.
- Support screen readers, scalable text, keyboard/controller navigation, sufficient contrast and reduced-motion preferences in future client UI.
- Keep important incident information available as text; do not communicate outage state only through color, animation or an image.
- For Steam, maintain its localized announcement fields and English fallback behavior as documented by Valve. [1]

No supported locale list, translation vendor, translation SLA or fallback language order is selected here.

## 9. Delivery and client integration boundaries

### 9.1 Public status API

A minimal read-only API is the first PSZ-owned capability worth considering. Illustrative shapes only (not existing routes):

- `GET /v1/public/status` — current public component snapshot, active incidents and upcoming maintenance.
- `GET /v1/public/status/incidents?cursor=…` — bounded public incident history.
- `GET /v1/public/status/incidents/{incidentId}` — one incident and its public timeline.
- `GET /v1/public/maintenance?from=…&to=…` — planned and recent maintenance windows.

These are route proposals, not implemented endpoints. Exact pagination, caching, locale negotiation and retention remain open.

The public read path should be available without player login. It should use strict response schemas, bounded query parameters, cache headers appropriate to freshness, and no private account/session context. It should not share an authorization dependency with gameplay admission.

### 9.2 In-game surface

An in-game “News / Service Status” panel may eventually consume public PSZ content. It should:

- load asynchronously and never block startup, authentication or matchmaking;
- show a compact status summary and link to full incident details;
- cache only safe, bounded public content;
- display a last-updated timestamp and stale marker;
- degrade gracefully if the API is unavailable;
- avoid modal interruption for low-urgency editorial posts;
- avoid rendering untrusted HTML; use a constrained content format or sanitized rendering;
- not rely on push notifications to communicate an active outage.

Do not add this UI until the game client project exists and the actual UX requirement is approved.

### 9.3 Steam distribution

For Steam, the initial workflow can remain manual through Steamworks Events and Announcements. A PSZ website may link to the Steam-generated RSS feed or consume the read-only Steam News API if an integration is justified. [1][2]

Do not scrape Steamworks partner pages or automate publisher UI interactions as a substitute for a supported API. No write integration should be implemented until Valve's current official documentation confirms the relevant supported interface and credential model.

### 9.4 Research 020 notification boundary

Research 020 addresses personal/durable notifications and best-effort push. A future incident or maintenance event may produce a notification to an eligible audience, but only through an explicit, separately reviewed policy:

- The incident/maintenance record remains the source of truth.
- A domain event may request notification delivery; the notification service does not own or rewrite incident state.
- Notifications must be deduplicated and may be suppressed or expired when superseded.
- Match-ready/gameplay-critical events remain outside this pipeline.
- Public status remains accessible without push permission or a registered device.
- Do not send a push for every status timeline update. Use severity/impact thresholds and rate limits.

The event catalogue, audience rules, opt-in preferences and delivery quotas are not selected in this document.

## 10. Monitoring, provider status and incident truth

AWS documents that its public Health Dashboard displays public service events across regions, while account-specific events are available in the signed-in account view. AWS recommends EventBridge for programmatic ingestion rather than depending on its RSS feed format, which it warns may change and may not contain all relevant data. [4]

This is useful operational input if PSZ uses AWS, but it does not provide PSZ's player-facing truth. The same principle applies to any hosting, database, identity or CDN vendor:

- Provider status is an upstream signal.
- PSZ synthetic checks and real player-facing telemetry establish whether PSZ functions are working.
- A provider incident should be mapped to affected PSZ components/regions only after impact is assessed.
- An integration failure must not automatically publish a false PSZ outage.
- An absence of provider incidents must not automatically mark PSZ operational.

Candidate evidence sources include synthetic login checks, queue-entry probes, controlled match allocation/join probes, server readiness, result persistence checks, database readiness, error/latency SLOs and support reports. Each check needs an owner, scope, freshness threshold and known failure modes. No thresholds or SLO targets are invented here.

## 11. Security, authorization and abuse controls

### 11.1 Roles and capabilities

Suggested capability separation:

- `content_author` — create/edit drafts;
- `content_reviewer` — review and approve content;
- `content_publisher` — publish, schedule, unpublish or archive editorial items;
- `incident_commander` — control incident state and public incident updates;
- `operations_editor` — propose maintenance windows and component updates;
- `operations_approver` — approve high-impact maintenance/public state changes;
- `status_reader` — read-only internal dashboard access.

A single person may hold multiple roles in a small team, but the system should retain the capability boundaries. High-impact incident closure or broad planned maintenance should support a second-person review when staffing allows. Emergency publication should be possible with a documented after-the-fact review, not an unlogged bypass.

### 11.2 Authentication and audit

- Use existing PSZ canonical account identity only after staff authentication and staff authorization have been separately designed.
- Do not treat ordinary player login as sufficient permission to publish.
- Require step-up authentication/MFA for privileged publishing and operational changes when the staff identity system supports it.
- Record immutable audit events: actor, action, target, previous/new revision, timestamp, reason and request correlation ID.
- Revoke staff capabilities promptly when access is removed.
- Avoid shared publisher accounts; Steamworks permissions should be assigned to individual authorized staff accounts as Valve documents. [1]

The inspected backend has no staff/admin role system or content-publishing authorization layer. These controls are design requirements, not current capabilities.

### 11.3 Content and URL safety

- Treat imported RSS/API content, uploaded images, Markdown/HTML, links and embeds as untrusted input.
- Prefer a constrained content schema; sanitize any HTML on the server and client.
- Allowlist media hosts and content types; validate size, dimensions and file signatures.
- Prevent script execution, unsafe URL schemes, open redirects and server-side request forgery in any URL preview/import feature.
- Do not automatically fetch arbitrary URLs supplied by an editor without network egress controls.
- Scan assets and retain provenance.
- Keep public posts free of private user information and internal incident evidence.
- Rate-limit write actions and prevent repeated publish/unpublish loops.

### 11.4 Integrity and publication

- Publication is an idempotent state transition with a unique revision/operation ID.
- A retried request must not create duplicate public posts or duplicate external distributions.
- Record external platform post IDs only after the platform confirms creation.
- If external publishing is manual, record the human-confirmed URL and actor; do not pretend it was API-verified.
- Correcting a published notice creates a new revision/update, not a destructive rewrite of the audit log.

## 12. Proposed data model (not a migration)

A future minimal model could contain:

| Table / aggregate | Purpose | Important invariants |
| --- | --- | --- |
| `public_content` | Editorial identity, type and lifecycle | Immutable ID; explicit state transitions |
| `public_content_revisions` | Locale-specific title/body/assets and revision history | Published revision is immutable; corrections create new revision |
| `public_content_distribution` | Steam/website/platform publication references | External IDs are unique per provider/app/content |
| `service_components` | Stable public component catalogue | Public IDs do not expose internal topology |
| `service_component_state` | Current projected public state | One current state per component/scope |
| `incidents` | Incident identity, owner, internal severity and lifecycle | Internal and public fields are separated |
| `incident_updates` | Append-only public/internal timeline updates | Server sequence and actor audit |
| `maintenance_windows` | Planned work and actual execution lifecycle | Planned times distinct from actual times |
| `operations_audit_events` | Security and operational audit trail | Append-only; no silent mutation |

Potential dimensions such as region, platform and affected cohort should be modeled explicitly only where operations can measure and support them. Do not create arbitrary free-form labels that later become permanent public API values.

This schema is illustrative. No SQL, migration, endpoint, service, worker or admin UI is created by this research.

## 13. Failure modes and expected behavior

| Failure | Required behavior |
| --- | --- |
| Steam news API unavailable | Use cached editorial data where appropriate; do not affect authentication, matchmaking or status authority |
| Steam RSS format/availability changes | Treat syndication as optional; retain canonical PSZ content if PSZ owns it |
| Public status API unavailable | In-game panel shows last-known timestamp/stale state and a fallback external status URL if configured |
| Database unavailable | Public status may serve a safe cached snapshot; never claim fresh operational state without evidence |
| Monitoring signal is stale | Mark internal component unknown and escalate; do not publish “operational” by default |
| Provider reports an incident but PSZ impact is unconfirmed | Investigate; do not automatically mark every PSZ component down |
| Scheduled maintenance runs long | Update the same maintenance record and publish a new timeline entry |
| Incident appears during maintenance | Create/link an incident; preserve both records |
| Localization is missing | Use the documented fallback locale and label/track fallback; never mix partial translations silently |
| Duplicate publication request | Idempotent response; no duplicate post |
| Unauthorized editor attempts status change | Deny and audit; editorial permission does not imply operations permission |
| Content contains unsafe markup or media | Reject or sanitize; never execute arbitrary content |
| Status integration is compromised | Revoke integration credentials, preserve audit, use manual status workflow and publish only verified facts |

## 14. Metrics and operational review

Potential metrics:

- time from first verified impact to first public incident update;
- time between material incident updates;
- incident detection-to-mitigation and mitigation-to-resolution duration;
- percentage of public incidents with affected component/region scope;
- planned maintenance notice lead time and schedule variance;
- stale status snapshot duration;
- public status API availability and cache age;
- content publication failures and duplicate-distribution attempts;
- translation coverage and stale-translation count;
- in-game status/news panel fetch success and render failure rate.

These are measurement candidates, not approved SLOs or targets. Do not optimize update frequency at the expense of accuracy; an empty “still investigating” message on a fixed timer is not necessarily useful if there is no new verified information.

## 15. Staged implementation recommendation

### Stage A — Operational process before software

1. Define public component names and owners.
2. Define incident severity and publication authority.
3. Write manual templates for planned maintenance, active incident, resolution and patch notes.
4. Decide where the public status page will live and how it remains reachable if the main game website/API is degraded.
5. Establish an on-call/manual fallback and correction procedure.

This stage can be completed without the UE project or a new backend service.

### Stage B — Minimal PSZ status service

After the service taxonomy and operational process are approved:

1. Add the smallest read-only public status projection.
2. Add incident and maintenance records with append-only updates and audit.
3. Add authenticated staff operations separately from public reads.
4. Add synthetic checks and freshness indicators.
5. Add bounded public history and a static/fallback status page.
6. Test provider outage, database outage, stale telemetry, duplicate updates, unauthorized changes and restore/recovery.

Do not begin with a complex event bus or a full CMS. The existing backend has no notification/outbox implementation yet, and Research 020 remains a separate design.

### Stage C — Editorial integration

1. Use Steamworks manually for Steam-native announcements.
2. Decide whether PSZ needs its own canonical editorial store for mobile/in-game/website content.
3. If yes, implement content drafts/review/locales and explicit publication.
4. Add optional Steam News read/RSS syndication only if there is a measurable use case.
5. Bind patch notes to verified release manifests.

### Stage D — Client surfaces

Only after the backend contract and UX are stable:

1. Add a non-blocking in-game news/status panel.
2. Add mobile presentation with the same content IDs and locale policy.
3. Add external links and accessibility behavior.
4. Integrate Research 020 notification events only under explicit audience/urgency rules.

## 16. Acceptance and verification matrix

| Test | Expected result |
| --- | --- |
| Public status read without login | Returns only public, bounded component/incident data |
| Status state transition replay | Same operation does not duplicate timeline entries |
| Out-of-order update | Rejected or reconciled by server sequence/version |
| Stale monitoring data | Does not silently show operational |
| Partial region outage | Only affected public scope changes where evidence supports it |
| Provider incident without PSZ impact | No automatic global PSZ outage |
| Maintenance crosses planned end | Existing record updated with revised state/time; audit preserved |
| Incident during maintenance | Linked incident and maintenance histories remain distinct |
| Editorial author publishes without capability | Denied and audited |
| Operations editor changes editorial item | Denied unless separately granted content capability |
| Steam API timeout | Cached/fallback editorial path; no gameplay dependency |
| RSS parser receives malformed content | Reject/skip safely; no unsafe HTML rendering |
| Missing translation | Whole-content fallback policy applied consistently |
| Patch notes reference unknown release | Cannot be labelled “available now” |
| Staged rollout | Announcement wording reflects partial availability |
| Duplicate external distribution | Idempotent operation or explicit reconciliation, no duplicate claim |
| Database restore | Current state reconstructed from authoritative records/audit according to documented recovery procedure |
| Public response inspection | No secrets, private identifiers, internal IPs, raw logs or sensitive topology |

## 17. Decisions deliberately left open

The following require product/operations approval or live platform evidence:

- exact public component catalogue and ownership;
- incident severity levels and player-facing wording;
- whether a standalone PSZ status domain/page is required at first launch;
- hosting and failure isolation for the status page;
- public status snapshot freshness and cache TTL;
- incident and maintenance history retention;
- region/platform scoping and supported localization set;
- staff identity, MFA and role-management implementation;
- whether PSZ needs a canonical editorial CMS or can rely on Steamworks plus a static site;
- whether Steam News API/RSS ingestion is needed;
- whether to publish any operational events to Steam automatically or manually;
- whether and when incident notices may generate Research 020 personal notifications;
- in-game news/status UX and polling interval;
- postmortem publication policy;
- any service-level objectives and alert thresholds.

No provider, CMS, translation service, external status-page vendor, write API, notification audience policy or retention duration is selected.

## 18. Source-backed findings vs proposals vs verification status

| Item | Classification | Evidence / status |
| --- | --- | --- |
| Steam Events and Announcements needs no game integration | Official documentation | Valve Steamworks Events and Announcements [1] |
| Steam can schedule events and localize content | Official documentation | Valve documents staging, start/end dates and full localization [1] |
| Steam generates a game RSS feed | Official documentation | Valve Events and Announcements [1] |
| `GetNewsForApp` retrieves news for an AppID | Official API reference | Valve ISteamNews [2] |
| Reviewed Steam News API reference proves a supported write API | Not established | Do not assume; current evidence describes read endpoints |
| AWS Health public dashboard is provider-level, with account-specific events behind sign-in | Official documentation | AWS Health Dashboard [4] |
| AWS recommends EventBridge rather than relying on RSS for programmatic health event ingestion | Official documentation | AWS Health Dashboard guidance [4] |
| Apple phased release progresses over seven days for automatic updates | Official documentation | App Store Connect [3] |
| Current PSZ backend has no inspected announcement/incident/maintenance-window feature | Repository source audit | Branch tree, router, runtime composition, migrations 001–014 and package scripts inspected |
| Proposed PSZ status API/data model/roles/lifecycle | Design proposal | Not implemented or runtime-tested |

## 19. Implementation boundary and final conclusion

This document is a research/design artifact only.

No production code, migration, route, database table, admin role, staff authentication, incident workflow, maintenance scheduler, public status page, Steam publisher integration, RSS worker, content CMS, localization pipeline, client UI, push notification or provider configuration was created or changed.

No production database, live Steamworks partner dashboard, cloud account, public deployment, UE 5.8 build or end-to-end status/announcement flow was tested.

**Conclusion:** Plague-Strike Zombie should not build a large news system merely to reproduce Steam's existing announcement distribution. Use Steamworks manually for Steam editorial posts. Separately establish a PSZ-owned, player-facing operational status source with verified component scope and incident history. Add a canonical cross-platform CMS and in-game news panel only if mobile/web/in-game requirements justify them. Keep Research 020 personal notifications independent and never make public status dependent on push delivery.

## Official references

1. Valve — Steamworks Events and Announcements Tools: https://partner.steamgames.com/doc/marketing/event_tools
2. Valve — Steamworks Web API Reference, ISteamNews Interface: https://partner.steamgames.com/doc/webapi/ISteamNews
3. Apple — App Store Connect, Release a version update in phases: https://developer.apple.com/help/app-store-connect/update-your-app/release-a-version-update-in-phases
4. AWS — AWS Health Dashboard: https://docs.aws.amazon.com/health/latest/ug/aws-health-dashboard-status.html
5. AWS — Monitoring events in AWS Health with Amazon EventBridge: https://docs.aws.amazon.com/health/latest/ug/cloudwatch-events-health.html
