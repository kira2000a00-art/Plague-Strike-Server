# Research 017 — Player Progression, Statistics, Match History and Competitive Records

**Status:** Research / architecture proposal only  
**Repository branch:** `research/steamworks-backend-scope-audit`  
**Engine target:** Unreal Engine 5.8 (fixed project target)  
**Scope:** PSZ-owned player progression and competitive records across Windows PC, Android and iOS

## 1. Purpose and decision boundary

This document defines a trustworthy data model and lifecycle for long-term player progression, gameplay statistics, match history, achievements, leaderboards and future competitive ratings in Plague-Strike Zombie (PSZ).

The central rule is that **PSZ backend records and server-validated match outcomes are authoritative**. Steamworks, EOS and Unreal Online Services may provide presentation, synchronization or platform-native features, but a provider statistic or client-submitted value must not become proof that a match event occurred.

This is a research proposal. It does not assert that any schema, endpoint, rating algorithm, achievement, leaderboard or runtime integration currently exists. No implementation or live provider test is included in this change.

### Explicit non-decisions

The following remain unselected until product decisions and measured play data exist:

- MMR/rating algorithm, calibration method, uncertainty model and placement-match policy.
- Rating ranges, promotion/demotion thresholds, matchmaking bands and acceptable confidence intervals.
- Season duration, reset/soft-reset policy, rewards and leaderboard archival policy.
- Exact statistic catalogue, retention periods and public/private visibility defaults.
- Whether EOS, Steamworks or a PSZ-hosted read API will serve each player-facing leaderboard.
- Whether match replays, round-event timelines or only compact match summaries ship at launch.

No numeric threshold or rating formula is proposed here.

## 2. System boundaries and sources of truth

Keep these domains separate:

| Domain | Authoritative owner | Purpose |
|---|---|---|
| Gameplay events during a match | Linux UE Dedicated Server | Validated actions and match simulation |
| Final match result | PSZ backend after server-authenticated result submission | Winner, roster, outcome, completion and result version |
| Lifetime/season statistics | PSZ backend | Aggregated player records derived from accepted results/events |
| Competitive rating | PSZ backend | Playlist- and season-scoped rating state |
| Match history | PSZ backend | Player-visible record of completed/eligible matches |
| Platform achievements/stats | Steamworks or EOS, if selected | Platform-facing display and convenience |
| Public leaderboards | PSZ backend or selected provider projection | Ranked views derived from approved PSZ data |

A client can request a profile, match history or leaderboard page. It cannot authoritatively submit kills, wins, rating changes, match duration, mission completion, achievement unlocks or final scores.

The backend must distinguish:
1. **Observed event:** a server-originated event or final result with verified provenance.
2. **Accepted record:** an event/result that passed schema, identity, match-state, roster and idempotency checks.
3. **Derived aggregate:** a statistic or rating calculated from accepted records.
4. **Provider projection:** a copy of an approved PSZ value sent to Steamworks/EOS.
5. **Display cache:** a read-optimized representation that can be rebuilt from canonical records.

Provider data is not the canonical ledger. A provider outage or rejected upload must not rewrite a valid PSZ match result.

## 3. Match result acceptance and integrity

A result should be accepted only from an authenticated, allocated Dedicated Server identity that is bound to the exact match and expected server build/protocol. The result envelope should include, at minimum:

- PSZ match ID and server/workload identity.
- Match allocation and admission binding identifiers.
- Server build/release identity and gameplay protocol version.
- Playlist, mode, region and ruleset/configuration revision.
- Canonical roster and stable PSZ account identifiers for participants.
- Final outcome, team assignment and completion/termination classification.
- Server-generated result/event sequence or equivalent consistency metadata.
- Result schema version and server-side creation timestamp.
- A unique idempotency key scoped to the match/result version.

These are proposed fields, not a claim that the current repository has them.

### Acceptance invariants

- The server identity must be authorized for the match; a generic backend service credential alone is insufficient.
- The match must exist and be in a state that permits a final result.
- Every participant must map to a valid roster slot/account for that match.
- Duplicate submissions of the same logical result must return the prior accepted outcome, not apply aggregates twice.
- Conflicting results for one match must be quarantined for reconciliation; last-write-wins is unsafe.
- Result processing must be transactional or use an outbox/ledger pattern that guarantees eventual, idempotent downstream projection.
- A result must not be accepted merely because a client, party leader, community server owner or platform leaderboard reports it.
- Community-hosted server records must not silently enter official ranked records unless a separately designed trust and eligibility policy explicitly permits it.

A server crash, disconnect or incomplete match may produce a terminal classification without producing a normal win/loss. The exact policy is playlist-specific and remains open. Do not convert every missing result into a defeat or reward event by assumption.

## 4. Canonical data model proposal

A normalized, versioned model is preferable to treating one mutable player row as the full history.

| Record | Key fields / intent |
|---|---|
| `match_result` | One canonical accepted result per match/result version; immutable after acceptance except controlled correction metadata |
| `match_participant_result` | Match, account, team/side, participation interval, outcome eligibility and per-player result summary |
| `match_event` (optional) | Server-originated, ordered event facts where detailed audit/replay/stat derivation is justified |
| `player_stat_definition` | Stable stat key, type, scope, aggregation semantics and schema version |
| `player_stat_ledger` | Append-only stat deltas/source references; unique source event/result and stat key |
| `player_stat_projection` | Rebuildable lifetime/season/mode aggregate for fast reads |
| `player_match_history` | Query-optimized index/projection referencing canonical match records |
| `player_rating_state` | Playlist, season, rating version, current value and algorithm version; exact fields depend on selected model |
| `rating_change` | Before/after values, reason, source match, algorithm version and audit metadata |
| `achievement_progress` | PSZ achievement definition/version and derived progress/unlock state |
| `provider_sync_outbox` | Durable provider projection jobs, retry state and idempotency key |
| `record_correction` | Authorized correction/reversal, reason, evidence reference, actor and before/after linkage |

The model may be consolidated or split after reviewing the existing schema and query workload. The table names above are conceptual and must not be mistaken for existing migrations.

### Append-only ledger vs event sourcing

A full event-sourced architecture is not automatically required. The minimum integrity requirement is that accepted results and stat/rating changes retain durable provenance and are not silently overwritten.

A practical initial design may use:
- immutable accepted match-result records;
- append-only stat/rating change records;
- transactional aggregate updates or a transactional outbox;
- rebuildable projections for profile/history/leaderboard reads.

Full event sourcing should be selected only if event replay, audit depth, temporal queries and operational cost justify it. Retaining every high-frequency gameplay event indefinitely would create storage, privacy and query-cost liabilities.

## 5. Statistics catalogue and aggregation rules

Stats should be explicitly typed and scoped. Candidate groups include:

- **Participation:** matches joined/completed, playtime, reconnects, abandon classifications.
- **Combat:** server-confirmed eliminations, assists if defined, deaths, damage dealt/received, objective-related combat.
- **Objectives:** objective interactions, successful/failed objectives, round contributions.
- **Team contribution:** mode-specific support and objective metrics, only where definitions are unambiguous.
- **Movement records:** personal bests such as a validated jump distance, if measured by authoritative rules and not easily farmed.
- **Progression:** XP/level or unlock progress only after a separate progression/economy policy is approved.

For every stat definition, specify:
- stable machine key and localized display name;
- numeric type, unit and overflow behavior;
- lifetime, season, playlist, mode or map scope;
- source event(s) and server-side eligibility predicate;
- aggregation operation (sum, max, count, ratio, duration, etc.);
- correction/reversal behavior;
- visibility and retention classification;
- definition version and migration semantics.

Do not aggregate ratios by averaging player-level ratios without considering denominators. Prefer storing numerator and denominator facts, then deriving the displayed rate. Define treatment of partial matches, team changes, disconnects, remakes and invalidated matches before calculating competitive statistics.

Avoid public metrics that reward harmful play patterns. Raw kills, damage or playtime should not automatically be interpreted as skill or contribution.

## 6. Match history and player-facing records

Match history should be a read model over accepted canonical results. A history entry may show:

- date/time and playlist/mode;
- map and region where disclosure is appropriate;
- team/side and match outcome;
- compact personal performance summary;
- match duration and completion classification;
- season/rating delta only when the rating system is active and the result is eligible;
- match ID or support reference suitable for dispute handling.

Privacy controls should allow the product to decide which fields are public, friends-only or private. Avoid exposing IP addresses, device identifiers, server credentials, hidden moderation evidence, internal anti-cheat signals or other participants' private account data.

History pagination must use stable ordering and opaque cursors or equivalent keyset pagination. Do not rely on offset pagination for a continuously changing feed. A correction should visibly update the derived entry while retaining an auditable internal correction trail.

A full round-by-round timeline or downloadable replay is a separate feature with separate storage, privacy, moderation and retention costs.

## 7. Competitive rating and playlist records

Rating is a product and matchmaking policy, not a simple statistic. If introduced, maintain independent rating state for each competitive playlist or explicitly defined rating pool. Do not mix casual infection modes, training, community servers and ranked competitive play by default.

Before choosing an algorithm, collect representative match data and define:
- what constitutes a rated match and eligible participant;
- how team outcomes and asymmetric roles are represented;
- how party composition and premade coordination affect interpretation;
- how placements, inactivity, season transitions and rating uncertainty work;
- how remakes, server faults, abandons and verified misconduct are handled;
- how rating corrections and appeals are audited;
- how matchmaking consumes rating without exposing exploitable internal details.

No Elo, Glicko, TrueSkill or custom formula is selected in this document. Do not set rating constants, uncertainty values, placement counts or queue thresholds without simulation and live-like test data.

A rating update must be derived from an accepted match result and applied once. Reprocessing a result after a retry, deployment restart or outbox replay must not double-apply the rating change.

## 8. Seasons, leaderboards and competitive record lifecycle

A season is a versioned product boundary. Its definition should include playlist eligibility, start/end timestamps, ruleset compatibility, rating policy version, leaderboard scope, reward policy and archival behavior.

Recommended lifecycle states:
1. Planned — definitions are being prepared; no player records are eligible.
2. Active — accepted eligible results update season projections.
3. Closing — new match eligibility follows an explicit cutoff policy; in-flight matches are reconciled.
4. Finalizing — late results, duplicate submissions and integrity holds are resolved.
5. Archived — results are read-only except controlled correction procedures.

Do not assume that a provider leaderboard automatically resets on a recurring schedule. Steamworks and EOS expose provider-specific leaderboard configuration and lifecycle behavior; PSZ should own season boundaries and canonical eligibility. Provider leaderboards should be treated as projections, not as the only permanent archive.

Leaderboards require explicit:
- scope (global, region, friends, playlist, season);
- sort direction and tie-break policy;
- eligibility and minimum participation policy;
- privacy/display-name policy;
- pagination and cache freshness behavior;
- handling for banned/sanctioned, deleted, renamed or privacy-restricted accounts;
- correction and season-finalization process.

For a cross-platform PC/mobile population, a PSZ-owned canonical leaderboard can provide consistent identity and policy. EOS supports cross-platform player/game data services; Steam leaderboards are Steam title-specific. Whether to publish both native Steam leaderboards and a PSZ cross-platform board remains a product decision.

## 9. Achievements and progression rewards

Separate three concepts:
- **PSZ achievement definition/progress:** canonical rule and unlock state owned by PSZ.
- **Platform achievement:** Steam or EOS-facing projection for platform profile/social display.
- **Gameplay entitlement/reward:** an actual item, currency or access grant, governed by the separate commerce/economy ledger.

An achievement unlock should be derived from accepted server results or other explicitly trusted sources. The client may display progress but cannot directly assert completion. Unlock and reward processing must be idempotent, versioned and auditable.

Achievement definitions should have stable IDs, localized text, icon/version, eligibility rules, hidden/public status, platform mapping and retirement behavior. Retiring a definition must not silently erase a legitimately earned historical unlock. If an achievement grants currency or an item, the grant must use the canonical entitlement/currency ledger and its own idempotency key; achievement state alone is not proof of a completed grant.

## 10. Provider integration assessment

### Steamworks

Steamworks Stats and Achievements associates data with a Steam account and can display achievements/statistics in the Steam Community profile. Steam leaderboards support persistent ordered entries. Steam documentation also describes a **Trusted** leaderboard write mode in which scores cannot be set by clients and must be submitted through the Steam Web API.

Implications for PSZ:
- Steam-native achievements are appropriate for the Steam storefront experience.
- Steam stats/leaderboards do not by themselves create a canonical cross-platform PSZ record.
- Trusted leaderboard writes may reduce direct client score submission, but PSZ must still validate the source result before backend submission.
- Steam provider data should be an outbound projection from accepted PSZ records; never use a Steam score as the sole evidence for match outcome.
- Steam account identity remains a provider identity mapped to the canonical PSZ account, not the universal data model.

### Epic Online Services

EOS Player and Game Data provides Stats, Achievements, Leaderboards, Player Data Storage and related services. EOS documentation describes cross-platform achievements and leaderboards, while the Social Overlay has platform-specific limitations. EOS Stats can support achievements and leaderboard ranking; its service quotas and deployment configuration must be considered in the integration design.

Implications for PSZ:
- EOS is a viable provider candidate for cross-platform achievement/stat/leaderboard projections, subject to identity and platform compatibility validation.
- EOS Player Data Storage is encrypted player-specific file storage, not a substitute for the transactional PSZ match-result ledger or relational match-history queries.
- Configure and test definitions in a non-production sandbox/deployment before live rollout.
- Use server-originated, backend-approved data for competitive values; do not expose privileged provider credentials in clients.
- Verify the exact EOS SDK/plugin version and UE 5.8 integration path before choosing Online Services EOSGS vs Online Subsystem EOS.

### Unreal Engine 5.8

The UE 5.8 Online Services Interface API exposes `IStats` and describes it as a way to upload stats to EOS or first-party platforms for stats queries, achievements and leaderboards. This is evidence of an API surface, not proof that a particular provider/plugin combination works for PSZ's full Windows/Android/iOS + Linux Dedicated Server topology.

The project must pin the UE 5.8 API/plugin choice after a small C++ prototype. Do not copy UE 5.9 setup instructions as if they were verified for UE 5.8.

### Provider boundary summary

| Capability | PSZ canonical service | Steamworks | EOS |
|---|---|---|---|
| Final match result | Authoritative | Not authoritative | Not authoritative |
| Match history | Canonical | No equivalent canonical PSZ history | Player data/file storage is not a relational match-history service |
| Lifetime stats | Canonical | Platform projection | Provider stats projection |
| Achievements | Canonical rule/unlock | Platform display projection | Cross-platform provider projection candidate |
| Competitive rating | Canonical algorithm/state | Leaderboard projection candidate | Leaderboard projection candidate |
| Cross-platform identity | Canonical account mapping | Steam provider identity | EOS Product User ID/provider identity |

## 11. Anti-boosting and competitive integrity

Progression systems create incentives to collude or manipulate results. Design controls before enabling public competitive rewards.

Threat scenarios include:
- win trading, arranged losses and repeated queue collusion;
- party boosting, alternate accounts and account sharing;
- farming weak/idle opponents or exploiting reconnect/remake rules;
- intentional team damage, objective sabotage or role manipulation;
- match-result replay, duplicate submission or server impersonation;
- leaderboard score manipulation and provider API abuse;
- exploiting stat definitions that count events without meaningful match eligibility.

Controls should include:
- server-derived event facts and match eligibility checks;
- rate/volume anomaly signals with contextual baselines;
- repeated-opponent and party relationship analysis, subject to privacy minimization;
- suspicious-match review queues and reversible competitive holds;
- separation of statistical anomaly from confirmed misconduct;
- evidence provenance, reviewer access controls, reason codes and appeal;
- no automatic permanent/global sanction based solely on one unusual stat or mass reports.

Anti-cheat signals are evidence inputs, not a substitute for a valid match result or a fair review process. Community-server local bans remain scoped to that server; they must not silently alter official global progression or ranked eligibility.

## 12. Corrections, disputes and data repair

Never silently edit a historical result or rating. Use an explicit correction record containing:
- affected match/result/player/stat/rating keys;
- previous accepted value and corrected value;
- reason code and human-readable rationale;
- evidence/source reference and reviewer/automation identity;
- timestamp, policy/algorithm version and approval trail;
- linked compensating ledger entries and provider re-projection jobs.

Correction workflow should be idempotent and reversible. If an accepted match is later invalidated, issue compensating stat/rating entries rather than deleting the original evidence. Provider projections should be reconciled after correction; if a provider cannot represent a reversal, the PSZ canonical record remains authoritative and the discrepancy is documented.

Player support must be able to locate a match using a safe public reference without exposing internal server credentials or sensitive anti-cheat evidence.

## 13. Privacy, retention and access

Progression records are personal data when linked to an account. Define a field-level purpose and retention policy before implementation.

- Collect only events required for gameplay, integrity, support and product analytics.
- Separate public profile data from private match metadata and restricted integrity evidence.
- Restrict raw event access by service role; log administrative reads and corrections.
- Avoid storing device fingerprints or network identifiers in public stat/history tables.
- Define export/deletion behavior across canonical records, provider projections, backups and legal/security holds.
- Use pseudonymous internal account IDs in analytics where feasible.
- Document provider data flows and account-linking implications in the privacy inventory.
- Do not promise full deletion of competitive records until legal, fraud-prevention and platform obligations are reviewed.

Exact retention durations are intentionally not selected here.

## 14. Proposed service/API boundaries

Conceptual read/write responsibilities:

| Operation | Caller | Authority and constraints |
|---|---|---|
| Submit final match result | Authenticated Dedicated Server | Exact match binding, server identity, schema, roster and idempotency validation |
| Get player stats | Authenticated client | Read only; account-scoped visibility policy |
| Get match history | Authenticated client | Read only; privacy filtering and cursor pagination |
| Get public leaderboard | Client/public web | Read-only projection; visibility and anti-abuse policy |
| Rebuild stat projection | Internal worker/admin job | Recompute from accepted ledger/result sources |
| Apply rating | Internal result processor | One update per eligible match and rating version |
| Sync Steam/EOS achievement/stat | Outbox worker | Provider credentials server-side; retry-safe projection |
| Correct result/stat/rating | Authorized review/admin workflow | Reason, evidence, audit, compensating entries and approval policy |

Do not expose a client API that accepts arbitrary stat deltas, rating values, match winners or achievement unlock IDs.

## 15. Reliability, idempotency and observability

Provider sync must not be in the critical path for accepting a valid PSZ result. A temporary Steam/EOS outage should delay a platform projection, not lose or invalidate canonical PSZ progression.

Required design properties:
- transactional result acceptance plus durable downstream work record;
- idempotency keys for result processing, stat ledger writes, rating updates and provider calls;
- bounded retries with backoff and dead-letter/quarantine handling;
- provider rate-limit awareness and batching where supported;
- reconciliation between canonical records and provider projections;
- projection rebuild tooling with dry-run and audit output;
- metrics for result acceptance/rejection, duplicate/conflict rates, projection lag, provider errors, rating processing and correction volume;
- no sensitive tokens, raw private evidence or unnecessary personal data in logs.

A periodic reconciliation job should identify missing, stale or conflicting projections without overwriting canonical data from provider state.

## 16. Verification and acceptance test matrix

| Area | Required test |
|---|---|
| Result provenance | Client, party leader and unauthorized server cannot submit an official result |
| Match binding | Valid server cannot submit a result for another match or stale allocation |
| Idempotency | Duplicate result/retry/restart does not double-count stats or rating |
| Conflict handling | Two different terminal results are quarantined, not last-write-wins |
| Roster integrity | Unknown account, duplicate slot and nonparticipant records are rejected |
| Partial match | Disconnect, crash, remake and server fault follow explicit playlist policy |
| Stat derivation | Rebuild from accepted source records yields the same projection |
| Rating | Reprocessing, season boundary and correction are deterministic under the selected algorithm |
| History privacy | Private fields and restricted evidence are never returned to unauthorized viewers |
| Leaderboard | Tie handling, pagination, hidden accounts, sanctions and corrections are consistent |
| Provider outage | Steam/EOS downtime queues projection work without losing canonical records |
| Provider security | Client cannot use privileged credentials or write trusted competitive values |
| Achievement reward | Duplicate unlock/reward event cannot grant currency/items twice |
| Correction | Authorized reversal creates compensating records and audit history |
| Abuse | Win trading/boosting signals create reviewable cases, not automatic unsupported sanctions |
| Retention/deletion | Export, deletion, backup restore and legal hold behavior match the approved policy |

## 17. Staged implementation gates

1. **Product definitions:** approve launch stat catalogue, history visibility, match eligibility and whether ranked play ships at launch.
2. **Backend design review:** inspect current migrations/services and map these conceptual records onto the actual codebase without duplicating existing structures.
3. **Result contract:** finalize the Dedicated Server result envelope and authenticated match binding with the session lifecycle and server security designs.
4. **Canonical records:** implement result acceptance and idempotent persistence before any platform projection.
5. **Read models:** add profile stats and match history with privacy and pagination tests.
6. **Competitive layer:** only after match-quality and abuse data exist, select rating algorithm and season policy; simulate before ranked launch.
7. **Provider prototype:** compare Steamworks and EOS in UE 5.8 using server-approved data, sandbox deployments and platform-specific test accounts.
8. **Launch readiness:** run concurrency, failure, privacy, abuse, provider outage and data-reconciliation tests; publish no unverified capability claims.

## 18. Repository inspection and implementation status

This artifact was prepared as a new research document on the existing research branch. The document itself does not inspect or modify production runtime code, migrations, API routes, Steamworks configuration, EOS deployment settings or Unreal project files.

**Verified in this task:** official Steamworks, Epic Online Services and Unreal Engine 5.8 documentation pages were consulted for the provider capability statements below.

**Not verified / not implemented:** no UE 5.8 project build, Windows/Android/iOS client test, Linux Dedicated Server test, Steamworks SDK call, EOS SDK call, provider sandbox, match result endpoint, schema migration, stat ledger, rating service, achievement or leaderboard was created or tested.

The current backend repository state must be inspected separately before implementation. This research document is not evidence that the proposed data model matches the existing schema.

## 19. Official references

1. Valve, Steamworks — Stats and Achievements: https://partner.steamgames.com/doc/features/achievements
2. Valve, Steamworks — Leaderboards: https://partner.steamgames.com/doc/features/leaderboards
3. Valve, Steamworks — Step by Step: Leaderboards (including Trusted writes): https://partner.steamgames.com/doc/features/leaderboards/guide
4. Epic, EOS — Player and Game Data Introduction: https://dev.epicgames.com/docs/epic-online-services/player-and-game-data/introduction
5. Epic, EOS — Stats Interface Reference: https://dev.epicgames.com/docs/epic-online-services/player-and-game-data/stats-interface/stats-reference
6. Epic, EOS — Achievements Interface Reference: https://dev.epicgames.com/docs/epic-online-services/player-and-game-data/achievements-interface/achievements-reference
7. Epic, EOS — Set Up Leaderboards: https://dev.epicgames.com/docs/epic-online-services/player-and-game-data/leaderboards-interface/leaderboards-guide/set-up-leaderboards
8. Epic, EOS — Player Data Storage Overview: https://dev.epicgames.com/docs/epic-online-services/player-and-game-data/player-data-storage-interface/player-data-storage-overview
9. Epic, Unreal Engine 5.8 — OnlineServicesInterface API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineServicesInterface?application_version=5.8
10. Epic, Unreal Engine 5.8 — IStats API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineServicesInterface/IStats?application_version=5.8

---
**End of Research 017.**
