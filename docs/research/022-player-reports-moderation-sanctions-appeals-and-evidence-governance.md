# Research 022 — Player Reports, Moderation, Sanctions, Appeals and Evidence Governance

**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Research branch:** `research/steamworks-backend-scope-audit`  
**Status:** Research/design only; no production implementation  
**Engine context:** Unreal Engine 5.8 remains fixed. This document defines backend and operational policy boundaries; it does not change the engine, target platforms or network architecture.

## 1. Executive summary

Plague-Strike Zombie needs a trust-and-safety system that can accept player reports, investigate suspected misconduct, apply scoped restrictions, preserve evidence and provide meaningful review/appeal paths. The system must not confuse a report with proof or a local community-server ban with a global game sanction.

**Project policy baseline:**

1. Community server owners and their authorized administrators control moderation on their own community servers. They may kick or locally ban players for violations of that server's rules, including suspected cheating. A local ban applies only to that community server.
2. The PSZ developer controls global sanctions that restrict access to the whole game or official PSZ online services. Examples may include substantiated cheating, exploitation, account compromise, or serious threats to service/security.
3. A report is an allegation and an investigative lead, not a finding of guilt. Neither one report nor a mass-report burst may automatically impose a punitive sanction.
4. Reports must be evaluated with independent evidence, context, confidence and a documented decision.
5. Every sanction needs a scope, reason code, effective time, expiry/review policy, decision owner and audit history.
6. Players need a clear notice and a way to appeal global sanctions. Appeals must be reviewed against the original evidence and decision record; the original decision-maker should not be the only reviewer where staffing allows.
7. Community server bans and global PSZ sanctions are separate records, authorities and enforcement paths. A community owner cannot create a global sanction, and a global sanction does not silently rewrite a community server's local ban list.
8. Evidence collection must be proportionate, privacy-minimized, access-controlled and retained only under a documented purpose/retention policy.

**Recommendation:** PSZ should own the canonical policy and global-sanction ledger even if an external platform service is later used as an integration or projection. EOS Reports/Sanctions may be evaluated as optional services, but they are not automatically selected and do not remove PSZ's responsibility to define and enforce consequences. Steam Game Bans are an optional Steam-specific mechanism with platform-specific effects; they must not become the only source of truth for cross-platform sanctions.

## 2. Scope and non-goals

### In scope

- Player-submitted reports and report categories.
- Evidence capture and provenance.
- Triage, investigation, findings and moderation decisions.
- Community-server-local moderation boundaries.
- Global PSZ sanctions and enforcement.
- Temporary, permanent and feature-specific restrictions.
- Player notices, appeals, reversals and corrections.
- Abuse resistance, mass-report manipulation and retaliation.
- Staff roles, audit, privacy, retention and access control.
- Steamworks and EOS Trust & Safety integration boundaries.
- Relationship to canonical PSZ account identity and cross-platform accounts.

### Explicitly out of scope

- Replacing server-authoritative anti-cheat or gameplay validation.
- Treating a client-side anti-cheat alert as conclusive proof without review.
- Automatically sanctioning players based only on report count, reputation, popularity or social pressure.
- Automatically applying global PSZ sanctions based on a community server's local decision.
- Automatically applying a permanent Steam Game Ban or VAC ban for any report.
- Publicly exposing reporters, private evidence, staff notes or account identifiers.
- Player chat moderation implementation, voice transcription or recording policy; those require separate privacy/product decisions.
- Legal conclusions for every territory in which the game may be distributed. Legal review is required before launch.
- Selecting EOS Reports/Sanctions, Steam Game Bans, VAC or any third-party moderation vendor.
- Implementing routes, migrations, moderation dashboards, sanctions or client UI in this research task.

## 3. Moderation domains and scope boundaries

Three distinct moderation domains are required.

### 3.1 Community-server-local enforcement

The community server owner/operator controls access to their own server, subject to the game's platform terms and applicable law.

Examples:

- kick from the current community server;
- temporary or permanent ban from that server;
- local mute or other local communication restriction if the server implements it;
- local appeal handled by that server's operator.

Required properties:

- The record is keyed to the community server's stable PSZ server identity and the canonical player account/platform identity observed at the time.
- The record is not automatically propagated to official matchmaking or other community servers.
- The owner/admin identity and local reason are recorded.
- A local ban cannot be used as an API shortcut to request a global PSZ sanction.
- The global PSZ service may receive a separately submitted report/evidence package for independent review, but it must not treat the local ban itself as proof.
- PSZ should provide clear UI wording that a restriction applies to one community server only.

A community server owner may choose stricter local rules than official PSZ matchmaking rules, provided the server remains within the product's applicable rules. The project should not imply that every local moderation decision is endorsed by the developer.

### 3.2 Official PSZ service enforcement

The developer controls restrictions on official PSZ services, including official matchmaking and official game servers.

Potential global or service-wide actions:

- restrict official matchmaking;
- restrict joining official game servers;
- suspend ranked/competitive participation;
- restrict a feature such as chat or voice, if that feature exists;
- temporary global online suspension;
- permanent global online ban for the most serious, well-substantiated cases.

A global sanction must be tied to a canonical PSZ account. Platform identities (Steam, EOS Connect, Apple/Google identity providers or future providers) are mappings to that canonical account, not separate independent punishment authorities.

The enforcement point must query the canonical PSZ sanction state before granting access to a protected official service. Client UI state is informational only; the trusted backend and authoritative server admission path enforce the restriction.

### 3.3 Platform-level enforcement

Steam VAC and Steam Game Bans have their own Steam-specific mechanics and visibility. EOS Sanctions has its own service model and API. These are optional platform integrations, not the canonical PSZ policy definition.

- PSZ must not assume a Steam ban is visible or enforceable on mobile.
- PSZ must not assume a provider's sanction is equivalent to every PSZ sanction type.
- Provider-side removal/revocation must be reconciled with PSZ's canonical ledger.
- A provider API outage must not silently convert an active PSZ sanction into unrestricted access.
- Platform-specific sanctions must be issued only after policy review and only when their scope/effect matches the underlying decision.

## 4. Reports are signals, not verdicts

A report is a structured allegation made by a player. It can be mistaken, malicious, retaliatory, coordinated or incomplete. The target may be innocent, the reporter may have misidentified the player, and the reported behavior may be a bug, network condition, unusual skill or legitimate game mechanic.

**Prohibited decision rule:** “N reports = automatic ban.”

Report volume can help prioritize triage, but must not be used as proof or as the sole sanction trigger. A sudden report spike can itself be a coordinated abuse attempt.

Recommended separation:

- **Report intake:** store the allegation and the reporter's session context.
- **Triage:** classify urgency, duplicate/related reports and immediate safety risk.
- **Evidence review:** examine authoritative telemetry and available corroboration.
- **Finding:** record whether the alleged violation is substantiated, inconclusive, not substantiated or invalid/abusive.
- **Decision:** apply no action, warning, feature restriction, temporary suspension or other scoped action according to policy.
- **Appeal:** independently review the decision and evidence.
- **Audit:** preserve the sequence of actions and access.

A report may be prioritized because of credible immediate risk, but any emergency temporary action must have a narrow scope, short duration, reason, review deadline and audit trail. A high report count by itself does not meet that threshold.

## 5. Report categories and intake

Candidate report categories:

| Category | Example | Evidence that may help |
| --- | --- | --- |
| Cheating / unauthorized advantage | Aim assistance, wall information, speed or damage manipulation | Server-side movement/combat telemetry, authoritative event logs, anti-cheat signal |
| Exploiting / abuse of game logic | Repeatedly abusing a reproducible unintended mechanic | Match replay/event sequence, server state, reproduction steps |
| Harassment / abusive communication | Targeted abuse or threats | User-submitted context, message/voice evidence only if collection is explicitly approved |
| Inappropriate name/profile content | Offensive display name or profile material | Exact content snapshot and timestamp |
| Griefing / intentional team sabotage | Repeated deliberate disruption beyond normal play | Match context, objective/action sequence, repeated pattern |
| Impersonation / fraud | Misleading identity or support impersonation | Relevant account/profile context and authenticated evidence |
| Other / safety concern | Issue not covered above | Bounded explanation and optional evidence |

Do not make categories so broad that every report becomes “cheating”. Reports should capture:

- reporter canonical account ID (server-side, never trusted from a client-supplied field);
- target canonical account ID resolved from the trusted match roster;
- match/session ID and relevant server ID;
- category and structured subcategory;
- server-derived event time and report-submission time;
- reporter's short explanation, with strict length/encoding limits;
- optional evidence references created through approved upload paths;
- client platform/build and game version where useful;
- report idempotency key and anti-abuse/rate-limit metadata;
- whether the reporter was a participant, observer or other authorized witness.

Do not allow arbitrary target IDs that were not present in the referenced match/session, except for a separately defined profile/content report flow. Resolve target identity from trusted server/backend state.

## 6. Evidence model and provenance

### 6.1 Evidence hierarchy

Evidence strength depends on the allegation. The following is a decision aid, not an automatic ranking algorithm.

| Evidence source | Potential value | Limitations |
| --- | --- | --- |
| Authoritative Dedicated Server event/state | High for server-observable actions | Server bugs, instrumentation defects and compromised server processes remain possible |
| Reproducible server-side anomaly across independent matches | High when independently validated | Requires rule/threshold validation and exclusion of known gameplay edge cases |
| Validated anti-cheat detection | Potentially strong, depending on detection provenance | False positives, unsupported platforms and provider-specific visibility constraints |
| Match replay or deterministic event log | Contextual corroboration | Must be integrity-protected and correctly versioned |
| Multiple independent reports with match context | Useful corroboration and prioritization | Reports may be coordinated or copied; independence must be assessed |
| Single player report | Investigative lead | Not proof |
| Screenshot/video supplied by player | Contextual clue | Can be edited, incomplete, misattributed or out of context |
| Community server local ban | Context only | Local policy and evidence may differ; not proof for global sanctions |
| Social-media post or public accusation | Weak lead | Identity, authenticity and context may be unverifiable |

### 6.2 Evidence envelope

Every retained evidence item should have:

- immutable evidence ID;
- owning report/case ID;
- evidence type and source;
- subject account/match/server references where applicable;
- server-observed timestamp and ingestion timestamp;
- producer identity/service and software/schema version;
- content hash and integrity metadata;
- classification/sensitivity label;
- access policy and retention/deletion schedule;
- chain-of-custody events (created, viewed, exported, redacted, deleted);
- confidence and known limitations;
- relation to other evidence (supports, contradicts, duplicate, derived-from).

Store large binary artifacts outside ordinary relational rows where appropriate, but keep their metadata, hash, access policy and lifecycle in the canonical case record. Never accept a client-supplied hash as proof of authenticity; compute it after controlled ingestion.

### 6.3 Evidence integrity

- Prefer server-generated evidence for server-observable game actions.
- Use synchronized server time; preserve client-reported event time separately and mark it untrusted.
- Bind evidence to match ID, server instance ID, build/protocol version and canonical account IDs.
- Use append-only evidence references and tamper-evident audit events.
- Restrict evidence export and record every access.
- Redact secrets, tokens, private communications unrelated to the case and unrelated players where possible.
- Avoid collecting full packet captures, raw voice recordings or continuous player surveillance by default.
- A missing replay or expired telemetry window must not be interpreted as evidence of guilt.
- Evidence generated by a client must be treated as untrusted until independently validated.

### 6.4 Evidence unavailable to the accused

Some anti-cheat systems intentionally withhold raw detection details to avoid teaching cheat developers how to evade detection. Epic's documentation states that raw data leading to certain EOS anti-cheat detections is not exposed to developers, while pending sanctions require developer review before activation. [3]

PSZ may need to withhold exploit-sensitive detection details, but the player-facing reason should still identify the broad rule violated, sanction scope and appeal path. “Secret evidence” must not become a blank cheque: the decision must have an accountable reviewer, documented confidence and internal evidence reference.

## 7. Investigation and case lifecycle

Proposed case lifecycle:

`submitted → triaged → investigating → decision_pending → closed`

Possible outcomes/statuses:

- `duplicate` — merged into another case while retaining the report reference;
- `invalid` — malformed, unrelated or outside scope;
- `insufficient_evidence` — cannot substantiate;
- `not_substantiated` — evidence contradicts allegation or does not support it;
- `substantiated` — violation established under the applicable policy;
- `referred` — sent to a different owner/domain for review;
- `reopened` — new evidence or successful appeal justifies a new review.

A case must distinguish:

- allegation;
- facts verified;
- facts not verified;
- evidence supporting the allegation;
- evidence contradicting the allegation;
- policy rule and version applied;
- reviewer finding;
- final decision and scope.

Do not collapse “no evidence found” into “false report”. A reporter may have acted in good faith while the evidence is inconclusive. Conversely, intentionally fabricated reports may be investigated separately, but the original report should not be punished merely because the target was not sanctioned.

### Triage priorities

Suggested operational priorities:

- **Critical:** credible imminent threat, account compromise affecting safety/security, active exploit threatening service integrity.
- **High:** credible cheating pattern affecting official competitive matches, targeted harassment with credible threat.
- **Normal:** routine cheating, griefing, abuse or profile reports.
- **Low:** duplicate, unclear or out-of-scope submissions.

These are candidate workflow labels, not approved SLAs. Triage priority must not automatically determine guilt or sanction length.

## 8. Sanction taxonomy and policy

### 8.1 Candidate sanction actions

| Action | Scope | Example use |
| --- | --- | --- |
| Warning / notice | Account, no access restriction | First low-severity substantiated violation |
| Feature restriction | One feature, e.g. chat/voice | Substantiated communication abuse |
| Ranked restriction | Ranked/competitive queue | Competitive integrity issue where full game ban is disproportionate |
| Official matchmaking restriction | Official matchmaking only | Confirmed abuse requiring removal from official matchmaking |
| Official server restriction | Official game servers | Severe or repeated violation |
| Global online suspension | All PSZ online services | Serious substantiated violation |
| Permanent global online ban | All PSZ online services | Severe or repeated high-confidence violation under an approved policy |

This table does not decide penalty durations or a mandatory escalation ladder. Penalties should be proportionate to severity, confidence, recurrence, impact, intent where demonstrable, prior valid findings and applicable policy.

### 8.2 Sanction record

Proposed canonical fields:

- immutable sanction ID;
- canonical PSZ account ID;
- sanction type/action;
- scope: community server, official ranked, official matchmaking, official servers, all PSZ online;
- scope reference (server ID, playlist ID, service ID) where applicable;
- reason code and policy version;
- concise player-visible reason;
- internal decision summary and evidence/case references;
- issued_by staff/system identity and authority;
- issued_at, effective_at, expires_at or permanent flag;
- review_at for emergency or time-limited decisions;
- status: pending, active, expired, revoked, superseded;
- appeal status and linked appeal ID;
- external provider references and synchronization state;
- audit/version metadata.

The scope must be explicit. Avoid an ambiguous boolean such as `is_banned` that cannot distinguish a community server ban, ranked restriction and global online suspension.

### 8.3 Temporary and permanent actions

- Temporary sanctions require explicit expiry timestamps and automatic expiry processing.
- Permanent sanctions require a reason code and stronger approval/review policy.
- Emergency temporary restrictions should expire or require affirmative renewal; they must not silently become permanent.
- Revocation must be effective across all relevant enforcement points, with bounded propagation and reconciliation.
- A sanction should not be extended simply because an appeal is pending unless the original policy and risk basis justify it and the player is notified.
- Expiry means the sanction no longer blocks the defined scope; it does not erase the audit record.

No numeric sanction durations are selected in this research.

## 9. Appeals and review

Steam's player support documentation states that players who wish to appeal a third-party Game Ban should contact the game's developer, because the developer holds the data describing why the ban occurred. [2] EOS documents sanction appeal creation and management as part of its Sanctions workflow. [1]

PSZ should offer a first-party appeal route regardless of whether an external platform sanction is also used.

### 9.1 Appeal intake

An appeal should include:

- appeal ID and target sanction ID;
- authenticated canonical account identity;
- submitted_at and status;
- player explanation, bounded in length;
- optional new evidence/reference;
- requested correction or relief;
- previous appeal/decision references, if any.

Do not let a user appeal another account's sanction unless an authorized legal/guardian/support process permits it.

### 9.2 Review procedure

- Verify the appellant controls the sanctioned canonical account.
- Load the original case, evidence references, policy version, reviewer and decision record.
- Check for new evidence, identity mismatch, incorrect scope, expired evidence, duplicate account mapping, procedural error or changed policy.
- Re-evaluate the evidence independently where possible.
- Record whether the original decision is upheld, reduced, modified, revoked or remanded for more investigation.
- Notify the player with a clear result and broad reason.
- Preserve the original decision and append the appeal outcome; never silently overwrite the history.

Where staffing allows, the appeal reviewer should not be the only person who made the original decision. If a solo developer must review both, record that limitation and require a structured checklist.

### 9.3 Appeal abuse

- Rate-limit appeal submissions without blocking legitimate access indefinitely.
- Do not punish a player merely for filing an appeal.
- Duplicate appeals may be linked to an open case rather than spawning unlimited investigations.
- New evidence can reopen a closed appeal.
- An appeal does not automatically suspend a sanction; define exceptions for obvious administrative error, identity compromise or serious harm from a likely false positive.

No appeal deadline, maximum appeal count or review SLA is selected.

## 10. Anti-abuse controls for report systems

### 10.1 Report spam and coordinated attacks

Controls to consider:

- per-account, per-match, per-target and per-time-window limits;
- idempotency keys to prevent retries creating duplicates;
- duplicate detection by match/target/category/context;
- burst and coordinated-pattern detection as triage signals only;
- require the reporter to have been in the referenced match for match-specific categories;
- prevent mass reporting through arbitrary target ID enumeration;
- hide report counts and reporter identities from targets and other players;
- do not reward players for report volume;
- do not let a single group coordinate a guaranteed punishment path;
- allow moderators to mark malicious report campaigns and correlate related cases.

A report rate limit should not prevent a player from reporting a separate urgent safety issue; use category-aware limits and a support escalation path.

### 10.2 Retaliation and conflicts

- A report must not automatically create a sanction against the target.
- A reporter must not be allowed to review their own report as a staff moderator.
- Staff decisions involving friends, clan members, rivals or personal disputes should support conflict-of-interest disclosure and reassignment.
- Community server owners cannot use the global reporting pipeline as a way to enforce their private local ban on official servers.
- The target should not receive reporter identity by default.
- Do not reveal whether another player has filed reports against a target.

### 10.3 Staff abuse

- Staff access is least-privilege and individually attributable.
- High-impact actions require reason codes and audit events.
- Bulk sanction actions require explicit confirmation, bounded batch size and elevated permission.
- Emergency actions require post-action review.
- Staff cannot delete evidence or audit events to hide their actions.
- Staff access and exports are logged and periodically reviewed.

## 11. Enforcement architecture and server authority

### 11.1 Enforcement points

For official services, enforce sanctions at trusted boundaries:

1. **Authentication/session layer:** resolve the canonical PSZ account; do not trust client-supplied account IDs.
2. **Matchmaking:** reject or restrict queue tickets according to the active sanction scope.
3. **Allocation/admission:** verify the sanction state again before issuing/consuming a match admission grant.
4. **Dedicated Server:** validate the server-issued admission grant and official match context; apply server-side restrictions relevant to the current session.
5. **Feature services:** enforce communication/progression/social restrictions at the owning service, not merely by hiding UI.
6. **Client:** display the reason/scope/expiry; never be the enforcement authority.

A stale client cache must not override the canonical backend state. Critical access decisions should fail closed if the sanction state cannot be safely verified, while avoiding a permanent accidental lockout caused by a transient provider outage. Define a bounded cache and recovery policy before implementation.

### 11.2 Community-server enforcement

Community-server moderation should use a distinct local data store and local admin authorization. If the server is registered in the PSZ directory, the directory may expose that it is community-operated, but the global sanction service should not own or synchronize its local ban list.

A community server can optionally submit a report to PSZ with match/server context. The submission enters the same independent review process as a player report. The fact that the server owner submitted it does not elevate it to a verdict.

### 11.3 Canonical account identity and cross-platform mapping

Research 010/019 established canonical PSZ account identity and platform identity mappings as the desired account model. Moderation should therefore:

- attach sanctions to canonical PSZ account ID;
- record which verified platform subject was present during the incident;
- preserve identity-link history and timestamps;
- handle account-link changes without accidentally transferring a sanction to an unrelated account;
- investigate duplicate, compromised or fraudulently linked accounts;
- avoid using display names as sanction identity;
- never publish platform account IDs in public ban notices unless a documented platform requirement demands it.

A sanction must not be applied to all accounts on a shared device/IP address without an independently approved basis. Network identifiers can be shared or dynamic and are not equivalent to account identity.

## 12. Steamworks and EOS integration audit

### 12.1 Steam VAC

Valve describes VAC as a Steam anti-cheat service for VAC-secured servers. Its documentation states that VAC only attempts to detect cheats reported by the developer; Valve does not independently seek out cheats for the title. VAC integration depends on Steam authentication APIs and server-side enforcement. [4]

Implications:

- VAC is not a universal moderation platform.
- It is Steam-specific and cannot be assumed to protect Android/iOS clients.
- VAC does not replace PSZ server-side validation, reports, investigations or appeal handling.
- A VAC result must be interpreted according to the Steam API response and PSZ's configured secure-server policy.
- No VAC integration is selected in this research.

### 12.2 Steam Game Bans

Valve's Game Ban infrastructure allows a developer to issue a game ban through `ICheatReportingService/RequestPlayerGameBan`. Valve states that the developer is solely responsible for the decision and that Game Bans are intended to manage cheating. Game bans affect that specific game, not the user's entire Steam account; the developer determines the duration, and players should contact the developer to appeal. [2][4]

Implications:

- Do not use Steam Game Bans for ordinary community-server rule disputes.
- Do not issue one based only on player report count.
- Do not treat a Steam Game Ban as a cross-platform PSZ sanction.
- If ever integrated, require a PSZ sanction decision with matching scope and evidence.
- Maintain a PSZ-to-Steam external action mapping and reconciliation process.
- Support removal/reversal through the platform API when the PSZ decision is overturned.
- Keep the Steam publisher key server-side only.

### 12.3 EOS Reports and Sanctions

Epic documents EOS Reports as a service for collecting player behavior reports, including cheating, verbal abuse and offensive profile content. EOS Sanctions stores sanctions, but Epic explicitly states that the game is responsible for implementing the actual consequences. The service supports temporary or permanent sanctions and a documented appeal workflow. [1][5]

EOS Game Services use the Connect Interface and can work with supported identity providers such as Steam without requiring every player to own an Epic Games account. [6]

Implications:

- EOS Reports/Sanctions are plausible optional components for cross-platform PSZ.
- EOS Sanctions is a record/management service, not a substitute for PSZ enforcement logic.
- PSZ still needs its own scope policy, community-vs-global boundary, canonical account mapping and appeal operations.
- Evaluate EOS data model, quotas, pricing/terms, availability, supported platforms, data export/deletion and operational dependency before selection.
- Do not make a provider outage silently disable PSZ's canonical sanction enforcement.
- No EOS Reports/Sanctions integration is implemented or selected.

### 12.4 UE 5.8 integration surface

Epic's Unreal Engine 5.8 API reference lists `IOnlinePlayerReportEOS` and `SendPlayerReport` in the OnlineSubsystemEOS plugin. UE 5.8 API references also list EOS Game Services interfaces for player reports and sanctions. [7][8]

This confirms documented API surfaces exist in the UE 5.8 reference; it does **not** confirm that the PSZ project has the plugin enabled, that a chosen SDK version is compatible, or that a live EOS product is configured. No UE build or runtime integration test is possible in this repository-only research task.

### 12.5 EOS anti-cheat platform caveat

Epic's current anti-cheat interface documentation lists Android and iOS among unsupported Anti-Cheat Client Interface platforms. It also recommends authoritative Dedicated Servers and describes the need for player reports in the anti-cheat detection workflow. [3]

This is relevant to the existing PC + Android + iOS target: EOS anti-cheat client coverage cannot be assumed uniform across all target platforms. This does not mean EOS Reports or Sanctions are unsupported on those platforms; their platform support must be checked separately. Do not infer support for one EOS interface from another.

## 13. Privacy, data minimization and retention

Reports and evidence may contain personal data, sensitive communications, identifiers and behavioral records. The GDPR's Article 5 includes purpose limitation, data minimization, accuracy and storage limitation principles; Article 17 describes a right to erasure subject to applicable conditions and exceptions. [9]

This is a technical design reference, not a determination that GDPR applies to every PSZ player or a substitute for jurisdiction-specific legal review.

Recommended controls:

- Define a specific purpose for each collected field.
- Collect only evidence needed to investigate the report category.
- Do not record full voice communications or continuous gameplay surveillance by default.
- Avoid retaining raw IP addresses or device identifiers longer than necessary; prefer short-lived security correlation tokens where possible.
- Separate reporter identity, target identity, evidence content and staff notes with different access policies.
- Provide a privacy notice describing report/evidence processing and the support/appeal route.
- Define retention per evidence type and case state; do not choose one indefinite retention period for all data.
- Delete or anonymize evidence when no longer needed, subject to documented legal/security holds.
- Preserve only the minimum sanction/audit facts required for enforcement integrity and legitimate dispute resolution.
- Keep legal hold, deletion exception and retention extension decisions attributable and reviewable.
- Support data access/correction requests without exposing another player's private report or evidence.
- Do not disclose reporter identity to the target unless a legal requirement or approved exceptional process requires it.

OWASP recommends logging security-relevant events with sufficient “when, where, who and what” context, protecting logs from unauthorized access/modification/deletion, minimizing sensitive data and testing logging behavior. [10]

## 14. Audit and accountability

Every meaningful moderation action should create an immutable audit event:

- actor type and actor ID (player, staff, automated system, provider integration);
- action and target object;
- timestamp from trusted server clock;
- previous and new state;
- reason code and policy version;
- case/evidence/sanction/appeal IDs;
- approval or emergency justification;
- request/correlation ID;
- provider response/reference where applicable.

Audit events should be append-only at the application level, protected from ordinary staff modification and monitored for missing writes. OWASP warns that logs can be attacked, contain sensitive data and require access control, integrity protection and controlled disposal. [10]

Operational logs, security detection logs, moderation case evidence and sanction audit records have different purposes. They should not be merged into one unrestricted “admin log” table.

## 15. Proposed data model (not a migration)

Illustrative aggregates:

| Aggregate/table | Purpose | Important invariants |
| --- | --- | --- |
| `player_reports` | Intake record and reporter context | One immutable report ID; reporter identity derived server-side |
| `moderation_cases` | Investigation grouping | Report can be linked to case; duplicates preserved as references |
| `case_evidence` | Evidence metadata and provenance | Immutable hash/provenance; controlled artifact access |
| `case_findings` | Reviewer conclusions | Finding references policy version and evidence reviewed |
| `moderation_decisions` | Decision and scope | No decision without authorized actor and reason code |
| `global_sanctions` | Canonical PSZ restrictions | Explicit scope, effective time, expiry and status |
| `community_server_bans` | Local server restrictions, if centrally supported | Strict server ID scope; cannot be interpreted as global |
| `sanction_appeals` | Appeal intake and outcome | Linked to sanction; original decision preserved |
| `moderation_audit_events` | Append-only accountability | Actor, action, target, reason and state transition |
| `provider_sanction_links` | Steam/EOS external references | Provider action is projection, not canonical authority |

Do not create a centralized community ban database unless product requirements justify it. Community server operators may keep local moderation state independently. If PSZ later offers hosted moderation tooling, it must still enforce server-scoped permissions.

No SQL, migration, route, table, endpoint, queue or service is implemented by this research.

## 16. API and workflow concepts (proposals only)

Potential future interfaces:

- `POST /v1/reports` — authenticated player report; target resolved against trusted match/session.
- `GET /v1/me/sanctions` — current player-visible sanctions for the authenticated canonical account.
- `POST /v1/sanctions/{sanctionId}/appeals` — appeal submission by the affected account.
- Internal staff-only case review endpoints for triage, evidence access, findings and decisions.
- Dedicated server/service-to-service sanction check used at official matchmaking/admission boundaries.
- Optional provider adapters for Steam Game Bans or EOS Reports/Sanctions, behind an explicit policy layer.

These are not existing routes. The current API router does not mount report, moderation, sanction or appeal handlers.

All write operations require authentication, authorization, CSRF protections where cookie sessions are used, rate limits, strict body-size/schema validation, idempotency and audit. Public clients must not be able to choose a sanction scope, actor, evidence confidence or target canonical identity.

## 17. Failure modes and expected behavior

| Failure | Required behavior |
| --- | --- |
| Report spam burst | Rate-limit and correlate; no automatic punishment |
| Coordinated mass reporting | Treat as possible abuse signal; require independent evidence |
| Evidence store unavailable | Preserve report metadata safely; mark evidence capture incomplete; do not invent evidence |
| Evidence hash mismatch | Quarantine item and investigate integrity; do not use as trusted evidence |
| Staff account compromised | Revoke staff access, freeze high-impact actions, audit recent changes |
| Moderator conflict of interest | Reassign or require second review |
| Sanction provider unavailable | Use canonical PSZ ledger for supported PSZ scopes; queue/reconcile optional provider projection |
| Provider says sanction active but PSZ says revoked | Reconcile and remove external action where supported; do not leave contradictory states silently |
| Sanction cache stale | Apply defined bounded fail-safe; record decision and retry; do not trust stale client state |
| Appeal succeeds | Revoke/modify canonical sanction and propagate reversal to enforcement points/providers |
| Appeal service unavailable | Preserve a safe submission path or clearly expose support fallback; do not discard player submission |
| Community admin submits a local ban as global proof | Treat as a report/evidence lead only |
| Player changes linked platform account | Re-resolve canonical account mapping; do not transfer sanction by display name |
| Data deletion request | Apply documented retention/legal-hold rules and record the result |
| Audit write fails | High-impact moderation action must fail closed or enter a controlled durable workflow; never silently execute without accountability |

## 18. Testing and acceptance matrix

| Test | Expected result |
| --- | --- |
| One report against a player | Report stored; no automatic sanction |
| Large burst of reports | Triage priority may change; no automatic sanction solely from volume |
| Report targets player absent from match | Rejected for match-specific category |
| Client supplies another reporter ID | Ignored; authenticated account is authoritative |
| Duplicate report retry | Idempotent or linked duplicate; no duplicate case flood |
| Community server bans a player | Restriction applies only to that server |
| Community admin attempts global ban | Denied; action audited |
| Global sanction issued | Canonical PSZ account and explicit scope required |
| Local ban submitted to global review | Evidence lead only; independent case review required |
| Temporary sanction expires | Enforcement stops at expiry; audit remains |
| Sanction revoked on appeal | Enforcement points and external provider projections reconcile |
| Appeal from unrelated account | Denied |
| Appeal by affected account | Accepted and linked to sanction |
| Reviewer changes original finding | New decision revision; original audit preserved |
| Staff reads sensitive evidence | Access logged and authorized |
| Malformed evidence upload | Rejected safely; no executable content |
| Evidence is missing or stale | Finding can be inconclusive; absence is not guilt |
| Steam provider outage | PSZ canonical sanction checks remain independent |
| EOS provider outage | PSZ canonical sanction checks remain independent |
| Account-link change | Sanction remains bound to canonical PSZ account under approved identity policy |
| Data deletion request | Retention/legal-hold workflow applied without silent audit destruction |
| Logging failure | No high-impact action executes without durable accountability |

## 19. Staged implementation recommendation

### Stage A — Policy before code

1. Publish the community-server vs global-sanction distinction in the rules and support pages.
2. Define violation categories, reason codes and sanction scopes.
3. Define evidence standards and prohibited automatic decision rules.
4. Define temporary/emergency restriction review and expiry.
5. Define appeal and correction process.
6. Obtain legal review of privacy notice, evidence collection, retention and cross-border processing.

This stage can be completed without the UE project or backend implementation.

### Stage B — Minimal first-party reports and case review

1. Resolve reporter/target identities through canonical account and trusted match data.
2. Implement report intake with idempotency and rate limits.
3. Store report metadata and approved server-side evidence references.
4. Add internal case triage and evidence review with least-privilege staff roles.
5. Add immutable moderation audit events.
6. Do not automate punitive action from report counts.

### Stage C — Canonical global sanctions and appeals

1. Implement the global PSZ sanction ledger with explicit scopes.
2. Enforce at matchmaking and official admission boundaries.
3. Add player-visible sanction details and authenticated appeal intake.
4. Add review, revocation, expiry and reconciliation.
5. Test fail-safe behavior during database/provider outages.

### Stage D — Optional platform integrations

1. Evaluate EOS Reports/Sanctions against data model, terms, supported platforms and cost.
2. Evaluate Steam Game Bans only for Steam-specific, substantiated cheating decisions.
3. Keep PSZ canonical records and provider references synchronized.
4. Test removal/reversal and provider outage paths.
5. Do not treat EAC client support as uniform across Windows, Android and iOS.

## 20. Decisions deliberately left open

- Final community server policy language and minimum required owner disclosure.
- Exact report categories and evidence types at launch.
- Whether voice/chat reporting is supported and what content can be retained.
- Staff identity, MFA, role management and staffing coverage.
- Case priority and review service levels.
- Sanction duration matrix and escalation rules.
- Emergency restriction criteria and review deadline.
- Appeal deadline, duplicate appeal policy and independent reviewer availability.
- Evidence retention periods, legal hold and deletion exception rules.
- Whether local community bans are stored only by each operator or optionally supported by PSZ tooling.
- Whether EOS Reports/Sanctions will be selected.
- Whether Steam Game Bans or VAC will be integrated.
- Cross-platform account-link edge-case policy.
- Player-facing notice wording and privacy policy updates.
- Cost, quotas, export/deletion behavior and provider dependency requirements.

No numerical thresholds, sanction durations, provider selection, legal conclusion or retention schedule is approved here.

## 21. Source-backed findings vs proposals vs verification status

| Item | Classification | Evidence / status |
| --- | --- | --- |
| Steam Game Ban is issued at developer's direction; developer is responsible for the decision | Official Steam support documentation | Valve Game Ban FAQ [2] |
| Steam Game Bans apply to the specific game, not all Steam | Official Steam support documentation | Valve Game Ban FAQ [2] |
| Players should contact the developer to appeal a third-party Game Ban | Official Steam support documentation | Valve Game Ban FAQ [2] |
| VAC depends on Steam authentication/server integration and developer-provided cheat reports | Official Steamworks documentation | Valve VAC/Game Bans [4] |
| EOS Sanctions stores sanction information; game implements consequences | Official Epic documentation | EOS Sanctions Guide [1] |
| EOS Sanctions supports appeals and temporary/permanent sanctions | Official Epic documentation | EOS Sanctions Guide [1] |
| EOS Reports collects player behavior reports, including cheating and abusive content | Official Epic documentation | EOS overview/Reports [5][6] |
| EOS Anti-Cheat client interface does not support Android/iOS | Official Epic documentation | EOS Anti-Cheat Interfaces [3] |
| UE 5.8 exposes an EOS player report interface | Official UE 5.8 API reference | IOnlinePlayerReportEOS [7] |
| Reports alone should not trigger sanctions | PSZ policy/design recommendation | Explicit project policy; not a platform requirement |
| Community-server bans are local-only; global sanctions belong to developer | PSZ policy decision | Project policy recorded in this research |
| Canonical PSZ sanction ledger, scopes, appeals and evidence model | Design proposal | Not implemented |
| Current inspected backend has no report/moderation/sanction/appeal implementation | Repository source audit | Full inspected source tree, router, runtime composition, contracts, migrations 001–014 and README |
| OWASP recommends security event logging, protected audit trails and sensitive-data minimization | Security guidance | OWASP Logging Cheat Sheet [10] |
| GDPR includes purpose limitation, minimization, accuracy and storage limitation | Regulation text | EU GDPR Article 5; Article 17 erasure subject to conditions [9] |

## 22. Implementation boundary and final conclusion

This document is a research/design artifact only.

No production code, migration, route, moderation dashboard, staff role, report intake, evidence storage, sanction ledger, appeal workflow, Steam Game Ban, VAC, EOS Reports/Sanctions integration, UE plugin configuration, client UI or live provider test was created or changed.

No production database, Steamworks partner account, EOS developer portal, live deployment, player case, private evidence or UE 5.8 build was accessed or tested.

**Conclusion:** PSZ should own a clear separation between community-server-local moderation and global developer sanctions. Reports are leads, not verdicts; report volume must never be a standalone punishment trigger. Global restrictions require evidence review, scoped reasoned decisions, expiry/revocation controls, auditability and an appeal route. EOS and Steam may provide optional platform capabilities, but neither replaces PSZ's canonical policy, cross-platform account model or trusted enforcement.

## Official references

1. Epic Games — Guide: Sanction Players: https://dev.epicgames.com/docs/epic-online-services/trust-and-safety/sanctions-interface/sanctions-guide/sanctions-intro
2. Valve — Steam Support: Banned by Game Developer (Game Ban): https://help.steampowered.com/en/faqs/view/46DB-4CEC-F7E9-49E5
3. Epic Games — Anti-Cheat Interfaces: https://dev.epicgames.com/docs/epic-online-services/trust-and-safety/anti-cheat-interfaces/anti-cheat-interfaces
4. Valve — VAC and Game Bans: https://partner.steamgames.com/doc/features/anticheat
5. Epic Games — EOS Reports Interface API Reference: https://dev.epicgames.com/docs/api-ref/interfaces/reports
6. Epic Games — EOS Overview / Trust and Safety: https://dev.epicgames.com/docs/epic-online-services/eos-overview
7. Epic Games — Unreal Engine 5.8 IOnlinePlayerReportEOS: https://dev.epicgames.com/documentation/en-us/unreal-engine/API/Plugins/OnlineSubsystemEOS/IOnlinePlayerReportEOS
8. Epic Games — Unreal Engine 5.8 OnlineServicesEOSGS: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineServicesEOSGS
9. European Union — Regulation (EU) 2016/679 (GDPR), Articles 5 and 17: https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng/
10. OWASP — Logging Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html
