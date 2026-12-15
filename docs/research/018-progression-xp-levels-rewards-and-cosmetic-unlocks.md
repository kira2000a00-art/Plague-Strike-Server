# Research 018 — Progression, XP, Levels, Rewards and Cosmetic Unlocks

**Status:** Research / architecture proposal only  
**Repository branch:** `research/steamworks-backend-scope-audit`  
**Engine target:** Unreal Engine 5.8 (fixed project target)  
**Platforms in scope:** Windows PC, Android and iOS  
**Related research:** 014 (economics and abuse controls), 017 (statistics, achievements and competitive records)

## 1. Purpose and boundaries

This document proposes a coherent player-progression and reward architecture for Plague-Strike Zombie (PSZ): account XP, player levels, unlock tracks, cosmetic ownership, reward claims, equipped loadouts and optional future seasonal progression.

The purpose is to prevent progression from becoming a collection of client-controlled counters or disconnected platform inventories. Every progression grant must have a defined source, eligibility rule, durable record and idempotent processing path.

**PSZ backend records are the canonical authority for PSZ account progression and cross-platform entitlements.** The Dedicated Server supplies trusted match facts; the backend decides which facts qualify for progression and grants rewards. The client presents progress and requests actions, but cannot set XP, levels, currencies, ownership, unlock flags or equipped item IDs as authoritative values.

This is a research artifact. It does not assert that the proposed services, tables, endpoints, currencies, items, rewards or UI exist. No runtime code, database migration, Unreal project, provider configuration or live integration is created by this document.

### Explicitly not decided

- Whether account XP and player levels ship at initial release.
- Whether PSZ uses one progression track or multiple mode/role tracks.
- XP amounts, level curve, cap, pacing, daily/weekly limits or reward cadence.
- Currency names, number of currencies, earn/spend rules or conversion rates.
- Exact cosmetic catalogue, rarity labels, item pricing or reward contents.
- Whether seasons, a paid pass, crafting, trading, gifting, drops or randomized rewards are ever introduced.
- Whether any cosmetic item is platform-tradable or marketable.
- Any purchase/payment provider or cross-platform purchase entitlement policy.

No numeric XP award, level threshold, daily cap, price, probability or reward quantity is invented here.

## 2. Separate the progression domains

Do not collapse all player progress into one mutable `level` or `inventory` field. The following domains have different trust and lifecycle rules:

| Domain | Meaning | Canonical authority |
|---|---|---|
| Match performance facts | Server-validated events and final outcome | UE Dedicated Server, accepted by backend |
| Account XP | Lifetime progression points awarded by PSZ rules | PSZ backend |
| Account level | Derived display/progression tier from XP and a versioned curve | PSZ backend |
| Seasonal progression | Progress tied to a specific season/track version | PSZ backend |
| Achievements | Milestone records, often non-repeatable | PSZ backend; provider projection optional |
| Currency balance | Spendable value, if the product later adds currencies | PSZ backend ledger |
| Cosmetic entitlement | Proof that the account owns/has unlocked an item | PSZ backend |
| Cosmetic inventory view | Query/read projection of owned items | PSZ backend |
| Equipped loadout | Selected owned cosmetics for permitted slots | PSZ backend validates; server enforces |
| Platform inventory | Steam-native item representation, if separately enabled | Steam Inventory Service for its own item records |

A statistic is not automatically XP. An achievement is not automatically a reward. A level is not proof of skill. A ranked rating is not progression currency. A cosmetic entitlement is not a gameplay advantage.

Keep Research 017's match-history/statistics/rating records separate from the progression ledger described here.

## 3. Trust model and event flow

Recommended flow:

1. A player participates in an official match on an authenticated, match-bound Dedicated Server.
2. The server submits a final match result and, only if required, a bounded set of server-originated event facts.
3. The PSZ backend authenticates the server identity, validates match binding, roster, result state, schema and idempotency.
4. The backend accepts the result and records the canonical result reference.
5. A progression processor evaluates the approved ruleset against accepted facts.
6. The processor appends XP/reward ledger entries using deterministic source keys.
7. Rebuildable projections update account XP, level, season track and reward eligibility.
8. The client reads the new state and may request a reward claim or loadout change.
9. The backend validates the request and returns the authoritative state.
10. Optional Steam/EOS integrations receive only approved projections; provider failure does not undo canonical PSZ progression.

The client must never submit an arbitrary `xp_delta`, target level, reward ID to grant, currency balance, item ownership record or match outcome.

The Dedicated Server should not directly decide a long-term account level or issue a platform inventory grant. It reports match facts; the backend owns progression policy and durable account records.

## 4. Progression rules and XP eligibility

An XP ruleset should be versioned and explicit. Each award definition should identify:

- Stable rule ID and version.
- Eligible playlist/mode and match completion classifications.
- Trusted source facts and validation requirements.
- Award calculation and any caps/eligibility exclusions.
- Whether the award is repeatable, once per match, once per day or once per season.
- Whether the award is affected by party size, role, team result or match duration.
- Effective dates and migration behavior.
- Abuse signals that can hold an award for review.
- Localization key and player-facing explanation.

### Candidate award categories

These are candidate categories, not approved awards or values:

- Participation in an eligible completed official match.
- Completion of mode objectives using server-confirmed objective events.
- Team contribution defined by mode-specific, measurable behavior.
- First-time tutorial or onboarding completion, verified by the appropriate trusted flow.
- Season-specific challenges whose conditions are checked against accepted facts.

Do not reward only raw kills, damage, match length or repeated low-effort actions by default. Such metrics can encourage farming, griefing, collusion or deliberate match prolongation. A reward rule must be assessed for how it changes player incentives.

### Eligibility safeguards

- Exclude training, private tests, untrusted community servers and invalidated matches unless a separate explicit policy allows them.
- A partial, crashed, remade or otherwise incomplete match must follow a documented playlist policy; do not infer a normal completion reward.
- Avoid granting full rewards to accounts that joined too late or did not satisfy participation criteria. Exact criteria require playtesting.
- Ensure team/role asymmetry is considered; do not apply one side's objective conditions blindly to another side.
- Repeated event submissions must not create repeated awards.
- A match later invalidated must follow a defined correction policy; never silently erase the audit trail.
- XP rules must not make deliberate disconnects, suicides, idling or repeated opponent farming optimal strategies.

The exact eligibility thresholds and award values remain open until representative playtests and abuse simulations exist.

## 5. XP ledger and level derivation

Prefer an append-only XP ledger with rebuildable account projections over a single mutable balance with no provenance.

Conceptual record:

| Field | Purpose |
|---|---|
| Account ID | Canonical PSZ account |
| Ledger entry ID | Unique immutable entry |
| Source type | Accepted match, challenge, admin correction, migration, etc. |
| Source ID | Match/result/challenge reference |
| Rule ID/version | Exact progression rule that produced the award |
| XP delta | Signed amount for grants or compensating corrections |
| Idempotency key | Prevents duplicate processing |
| Created-at timestamp | Audit and ordering |
| Reversal/reference | Links corrections to original entries |
| Metadata | Minimal, non-sensitive explanation/context |

The aggregate XP projection can be recalculated from ledger entries. The account's current level should be derived from a versioned level-curve definition rather than independently mutated by multiple services.

### Level curve versioning

A level curve is a product configuration with explicit version identity. It must define:
- XP required for each level or a deterministic formula.
- Maximum level or prestige behavior, if any.
- Behavior when the curve changes.
- Whether XP is cumulative or level-local.
- How existing accounts migrate without losing or duplicating earned progress.
- Whether a level-up reward is granted once per level and curve version.

Do not silently change the meaning of an existing level. If a curve changes, preserve the old version and define a deterministic migration/recalculation policy. Avoid a design where clients calculate their own authoritative level from a locally bundled curve that may be stale.

## 6. Reward catalogue and unlock model

A reward definition should be separate from the ownership grant. This permits content updates without rewriting the player's history.

Conceptual definitions:

- `reward_definition`: stable reward ID, type, content reference, eligibility, version, active dates and localization keys.
- `progression_track`: lifetime/season/other track identity and version.
- `progression_node`: requirement and reward references for a track node.
- `reward_grant`: account, reward, source, grant status, idempotency key and audit metadata.
- `cosmetic_definition`: stable cosmetic ID, asset/content references, permitted slots, compatibility tags and retirement state.
- `cosmetic_entitlement`: canonical account ownership record and grant provenance.
- `loadout`: account, loadout slot, selected cosmetic and revision.
- `reward_claim`: claim request/result where the design requires an explicit claim action.

Reward types may include:
- Cosmetic entitlement (character appearance, weapon finish, emblem, profile decoration).
- Non-spendable account milestone or title.
- A future currency grant, only if a currency ledger is separately approved.
- A platform achievement projection.
- A seasonal badge or historical record.

A reward definition must not embed an irreversible grant operation in a client-facing display endpoint. Displaying a reward preview is read-only; claiming/granting is a separate idempotent state transition.

## 7. Cosmetics and gameplay fairness

The initial cosmetic architecture should preserve competitive readability and avoid pay-to-win effects.

Potential cosmetic categories include character appearance, infected appearance, weapon finish, gloves, insignia, profile decoration and other visual-only content. Every cosmetic needs explicit compatibility rules for character class/team, weapon, animation, first-/third-person view and platform rendering constraints.

### Gameplay invariants

- Cosmetics must not change weapon damage, recoil, fire rate, spread, movement speed, hitboxes, collision, health, armor, ability cooldowns or other competitive gameplay parameters.
- Cosmetic meshes/materials/FX must not conceal critical silhouettes, team identity, hit feedback, objective state or visibility-critical effects.
- Server gameplay logic must not trust a client-provided cosmetic to modify gameplay state.
- The server should validate that the account owns the selected cosmetic and that it is legal for the current slot/team/character.
- Client asset loading and presentation may be local, but the authoritative selected item identity comes from the validated account/loadout state.
- Missing or incompatible assets must fall back to a safe default without blocking match admission.
- Mobile performance and low-quality readability require dedicated asset budgets and visual QA; a PC cosmetic cannot be assumed safe on mobile.

No visual content or specific cosmetic design is approved by this research document.

## 8. Loadouts, equip requests and match snapshots

A player may have one or more cosmetic loadouts, but the server must validate every selection.

Proposed equip flow:
1. Client sends a request to equip a cosmetic in a defined slot.
2. Backend checks account ownership, item active state, slot compatibility and any account restrictions.
3. Backend writes a new loadout revision atomically.
4. Client receives the canonical loadout state.
5. At match admission or an approved synchronization boundary, the server obtains/validates the allowed cosmetic selection.
6. The match uses a stable snapshot or versioned reference so mid-match account changes cannot cause inconsistent presentation or trust behavior.

Do not trust a cosmetic ID simply because it appears in a client RPC. The server should validate ownership or use a short-lived, signed/opaque backend-issued loadout authorization bound to account, match and loadout revision. The precise mechanism requires integration with the existing match-admission design.

Community server owners may choose local cosmetic restrictions for their own server if that feature is later implemented. They must not grant official global PSZ entitlements or alter the canonical account inventory.

## 9. Seasonal tracks and optional pass systems

Seasonal progression should be an independent track with a fixed definition/version and explicit lifecycle. It must not overwrite lifetime XP, permanent achievements or ranked rating.

A seasonal track definition should specify:
- Season ID and content/configuration version.
- Start/end and closing/finalization policy.
- Eligible playlists and accepted match classifications.
- Progression source facts and rule versions.
- Free vs paid reward lanes, only if a paid pass is approved.
- Reward definitions and grant/claim behavior.
- Late join, purchase timing, refunds/chargebacks and season-end handling if monetized.
- Archived historical display and entitlement preservation.

A paid battle pass is not selected or recommended as a launch requirement. If considered later, it requires a separate business, storefront, consumer-protection, refund, tax and platform-policy review. Paid ownership and earned progression must remain distinct records. A purchase does not make unearned gameplay results true; it only changes eligibility for explicitly defined paid-lane rewards.

Do not make a player lose an already-earned permanent cosmetic merely because a season ends. Time-limited availability and permanent ownership are different concepts.

## 10. Currency and spendable economy boundary

XP is not currency. A level is not a wallet. A cosmetic unlock is not a purchase receipt.

If PSZ later introduces spendable currency, it needs a separate append-only currency ledger with:
- source and transaction identity;
- earn/spend/reversal transaction types;
- account and currency type;
- idempotency key;
- balance projection and reconciliation;
- purchase/provider transaction reference where relevant;
- authorization and audit trail;
- negative-balance/chargeback policy;
- fraud and rate-limit controls.

Never implement a spend operation as an unguarded client-side decrement. A purchase receipt must be independently verified with the relevant storefront/provider before granting paid entitlements. Refunds, chargebacks and duplicate notifications require explicit idempotent handling.

Research 014 already covers provider commerce and entitlement architecture. This document does not duplicate or select a payment integration.

## 11. Steamworks Inventory Service assessment

Valve documents Steam Inventory Service as a persistent player-inventory feature that can operate serverless or with a trusted game server. Valve explicitly warns that a client cannot be trusted to grant specific items in a serverless flow because client keys can be captured. The documentation describes item definitions, inventory retrieval, playtime drops, purchases, bundles/generators and exchanges.

For PSZ:
- Steam Inventory Service is a possible Steam-native inventory projection/feature, not automatically the canonical cross-platform inventory.
- Any item grant tied to a specific match result, challenge or PSZ progression rule must originate from trusted PSZ backend logic or a properly authenticated trusted server flow.
- Do not place Steam publisher Web API keys or privileged credentials in the client.
- Steam item definitions and Steam item instance IDs are provider-specific identifiers; map them to stable PSZ cosmetic/reward IDs.
- Trading/marketability can transfer ownership outside PSZ's own account ledger. If enabled, this creates a cross-platform ownership synchronization and fraud/reversal problem and must be explicitly designed first.
- Steam bundles, generators, playtime drops and exchange recipes are optional provider capabilities, not requirements for PSZ progression.
- Steam-native inventory should not be assumed available on Android/iOS under the user's desired single PSZ account model without a verified identity, platform and entitlement design.

Valve's documentation states that Steam's exchange operation checks recipes and atomically consumes materials/grants the output item. This is useful provider functionality, but it does not remove PSZ's need to reconcile canonical ownership and any cross-platform restrictions.

**Current decision:** no Steam Inventory Service integration, trading, market, random generator or drop system is selected.

## 12. EOS Player and Game Data assessment

Epic's EOS Player and Game Data services include Stats, Achievements, Leaderboards, Player Data Storage and Title Storage. Epic describes Stats as a source for player statistics, achievement unlocking and leaderboard ranking. Player Data Storage is encrypted player-specific file storage accessible across supported devices; it is suitable for files such as saved games/replays, not a substitute for a transactional PSZ entitlement ledger.

For PSZ:
- EOS Stats/Achievements may mirror approved progression milestones or platform-facing achievements.
- EOS Leaderboards are for ranking selected stats; they do not replace the PSZ reward/ownership ledger.
- EOS Player Data Storage should not be used as the only canonical source for XP, spendable currency or cosmetic ownership because those require transactional grants, queries, reconciliation and server-side authorization.
- EOS service quotas and rate limits must be considered before bulk progression sync.
- Verify exact UE 5.8 plugin/API compatibility and platform topology in a prototype; do not infer integration from the general service overview.
- Keep provider identity mapping separate from PSZ canonical account identity.

EOS does not appear in the reviewed Player and Game Data service list as a turnkey cross-platform item inventory/economy equivalent to Steam Inventory Service. Do not claim that EOS provides a Steam-like item trading/market inventory based on Stats, Achievements or Player Data Storage.

## 13. Abuse cases and controls

Progression/reward systems create incentives that can be exploited:

| Threat | Example | Required control |
|---|---|---|
| Client forgery | Client submits XP or level | Ignore client-supplied authoritative deltas; derive from accepted facts |
| Result replay | Same match result processed twice | Unique source key and idempotent ledger transaction |
| Event spam | Repeated objective RPCs | Server-side state validation, rate limits and deduplication |
| AFK farming | Player remains idle for rewards | Explicit participation/eligibility policy and reviewable signals |
| Win trading | Players arrange outcomes for XP | Repeated-opponent/party anomaly signals and human review |
| Alternate-account farming | Rewards transferred through collusion | Account relationship signals with privacy minimization |
| Reward claim race | Parallel requests claim one unlock twice | Atomic state transition and unique constraint |
| Currency race | Concurrent spend exceeds balance | Transactional balance check and append-only spend ledger |
| Entitlement duplication | Retry grants same cosmetic repeatedly | Unique grant key and idempotent processing |
| Loadout spoofing | Client equips unowned item | Backend ownership and server-side match validation |
| Provider divergence | Steam/EOS projection differs from PSZ | PSZ canonical ledger and reconciliation jobs |
| Admin abuse | Staff grants items without justification | Least privilege, reason codes, approval where warranted and immutable audit |
| Season boundary abuse | Match starts before cutoff and ends after | Explicit timestamp/eligibility policy and versioned season rules |

An anomaly is not automatically proof of cheating. Temporary review holds, reversals and sanctions need the evidence and appeal safeguards documented in Research 023. Do not automatically globally ban an account solely because it earned XP unusually quickly or received multiple reports.

## 14. Data model and transaction boundaries

Conceptual records (not existing migrations):

| Record | Role |
|---|---|
| `progression_rule_set` | Versioned XP/eligibility rules |
| `progression_rule` | Individual award rule and source predicate |
| `account_xp_ledger` | Append-only XP grants/reversals |
| `account_progression_projection` | Current lifetime XP and derived level/version |
| `season_definition` | Season timing, state and ruleset references |
| `season_progression` | Account progress per season/track |
| `reward_definition` | Stable reward catalogue entry |
| `reward_grant` | Idempotent entitlement grant provenance |
| `cosmetic_definition` | Cosmetic catalogue, slots and compatibility |
| `cosmetic_entitlement` | Canonical ownership |
| `loadout` | Selected cosmetics and revision |
| `currency_ledger` (only if currency approved) | Earn/spend/reversal transactions |
| `provider_projection_outbox` | Retryable Steam/EOS sync work |
| `progression_audit_event` | Corrections, manual grants and policy changes |

Transaction boundaries:
- Accept a result once and persist its progression work item atomically.
- Process each award source idempotently; do not update the projection if the ledger insert fails.
- Grant reward entitlement and mark its source processed atomically, or use a durable outbox with deterministic idempotency keys.
- Equip only an owned, active, compatible cosmetic and increment loadout revision atomically.
- Currency spending (if ever enabled) must check available balance and append the debit in one transaction.
- Provider calls occur asynchronously after canonical state is committed; retry without re-granting the PSZ entitlement.

## 15. API boundaries

Conceptual operations:

| Operation | Caller | Rules |
|---|---|---|
| Get progression profile | Authenticated client | Read-only account-scoped view |
| Get reward track | Authenticated client | Read-only versioned definitions and current eligibility |
| Get cosmetic catalogue | Client | Public active catalogue only |
| Claim eligible reward | Authenticated client | Backend rechecks eligibility and idempotency |
| Equip cosmetic | Authenticated client | Backend checks ownership, active state, slot and compatibility |
| Submit match result | Authenticated Dedicated Server | Existing server-bound result acceptance contract; not client callable |
| Process progression | Internal worker | Trusted accepted facts only |
| Grant/reverse reward | Restricted backend/admin workflow | Reason, provenance, audit and approval policy |
| Sync provider item/achievement | Outbox worker | Server-side credentials; provider projection only |
| Spend currency | Authenticated client request | Backend validates wallet and item price atomically; only if economy approved |

Do not expose endpoints that accept:
- arbitrary XP or level values;
- arbitrary reward grant IDs;
- cosmetic ownership assertions;
- wallet balances or client-calculated purchase totals;
- a platform inventory result as the sole proof of a PSZ match reward.

## 16. Content, localization and platform presentation

Progression definitions should use stable localization keys rather than embedding UI strings in backend rules. Store localized text and presentation metadata in the appropriate content/localization pipeline, not as authoritative gameplay facts.

The PC and mobile clients may present the same progression state with different layouts and input affordances. The underlying account records and eligibility rules should remain consistent across Windows, Android and iOS. Mobile UI must account for smaller screens, touch interaction, accessibility and low-bandwidth synchronization.

Cosmetic assets require:
- stable content IDs and versioning;
- platform-specific asset variants where needed;
- safe fallback when an asset is absent or outdated;
- memory/texture/material budgets;
- team/role silhouette readability;
- no hidden gameplay-affecting configuration in cosmetic data;
- compatibility testing for first-person and third-person views.

A localization or asset update must not change the meaning of a reward ID or revoke an entitlement.

## 17. Privacy, support and account lifecycle

Progression and cosmetic ownership are account-linked records. Define purpose, visibility, access and retention per field.

- Public profiles should expose only approved level, selected cosmetics and achievement summaries.
- Private XP ledger entries, purchase references, moderation holds and internal abuse signals must not be public.
- Support tooling should locate a grant by a safe reference and explain its source without exposing credentials or internal risk models.
- Account deletion/export must reconcile canonical progression, provider projections, purchase/entitlement obligations, backups and applicable legal/security holds.
- A deleted account must not be restored with stale progression from a backup after a deletion tombstone has been applied.
- Do not promise that a paid entitlement, Steam item, platform achievement or legally retained transaction record can always be deleted or transferred; define the policy with platform/legal review.
- Administrative grants and corrections require actor identity, reason, scope and audit history.

Related privacy and deletion architecture is covered in Research 013 and Research 025.

## 18. Observability and reconciliation

Monitor progression pipeline health separately from match result acceptance and provider sync:

- accepted match results awaiting progression;
- processing latency and backlog age;
- duplicate/idempotent event rates;
- rejected awards by rule and reason;
- XP ledger/projection reconciliation mismatches;
- reward claim conflict/retry rates;
- entitlement grant counts and reversal counts;
- loadout validation failures;
- currency ledger reconciliation (if enabled);
- Steam/EOS projection backlog, errors and rate-limit responses;
- unusual award patterns requiring review.

Metrics must not expose player secrets or unnecessary personal data. Reconciliation should compare projections to canonical ledger entries and repair projections from the ledger, never overwrite canonical records from a provider's stale copy.

## 19. Verification and acceptance test matrix

| Area | Required test |
|---|---|
| Authority | Client cannot set XP, level, reward, ownership or currency balance |
| Match provenance | Untrusted/community/test result cannot grant official progression by default |
| Idempotency | Replayed result/event cannot award XP or reward twice |
| Rule versioning | Historical award remains explainable under its original rule version |
| Level curve | Rebuild and migration preserve earned XP and deterministic level |
| Partial match | Disconnect/crash/remake follows explicit playlist eligibility policy |
| Anti-farm | Idle, repeated objective, self-harm and win-trading scenarios are tested |
| Team asymmetry | Both human and infected roles have fair, explicit eligibility rules |
| Reward claim | Concurrent claim requests create one entitlement |
| Cosmetic ownership | Unowned, retired or incompatible item cannot be equipped |
| Match snapshot | Loadout changes cannot create inconsistent in-match authorization |
| Cross-platform | Same PSZ account sees consistent canonical XP/entitlements on PC/mobile |
| Provider outage | Steam/EOS outage delays projection only; canonical grants remain intact |
| Provider mismatch | Reconciliation does not import untrusted ownership from provider state |
| Currency (if approved) | Concurrent spends, retries, refunds and chargebacks remain consistent |
| Season boundary | In-flight match and delayed result follow documented cutoff rules |
| Admin controls | Unauthorized/manual grant attempts are denied and audited |
| Privacy | Private ledger, purchase and risk data are not exposed in public profile |
| Deletion/restore | Tombstones prevent deleted progression from reappearing after backup restore |
| Content compatibility | Missing/old cosmetic asset falls back safely without match admission failure |
| Mobile performance | Cosmetic presentation meets platform-specific memory and readability budgets |

## 20. Staged implementation gates

1. **Product scope:** decide whether lifetime XP/levels and cosmetic unlocks are part of launch; do not assume a paid pass or currency.
2. **Rule design:** define eligible modes, trusted facts, anti-farm incentives and completion policy before assigning XP values.
3. **Backend inspection:** map proposals to existing account/result/schema code before designing migrations; avoid duplicate services.
4. **Canonical ledger:** implement idempotent XP and entitlement grants from accepted match results.
5. **Projection:** derive level/profile/track state from versioned ledger/configuration.
6. **Cosmetic ownership/loadouts:** implement catalogue, entitlement checks, slot compatibility and match-bound validation.
7. **Provider prototype:** test Steam Inventory Service only if Steam-native inventory is required; separately test EOS Stats/Achievements for projection needs. Validate UE 5.8 and PC/mobile identity flows.
8. **Economy review:** only if currencies, purchases, passes, trading or random rewards are proposed; perform storefront/legal, fraud, refund and platform review first.
9. **QA and rollout:** run abuse, concurrency, migration, privacy, provider-outage and mobile presentation tests before exposing progression to all players.

## 21. Repository and implementation status

This document is a research artifact on the existing research branch. It does not modify runtime code, migrations, API routes, Steamworks configuration, EOS deployment settings or Unreal project files.

**Verified through official documentation reviewed for this research:** Valve Steam Inventory Service supports persistent Steam inventories and documents the trusted-server boundary, item definitions, drops, purchases and exchange recipes. Epic documents EOS Stats, Achievements, Leaderboards and encrypted Player Data Storage as separate Player and Game Data services.

**Not implemented or tested:** no XP ledger, level curve, reward catalogue, cosmetic entitlement, inventory/loadout endpoint, currency ledger, season track, Steam Inventory Service integration, EOS progression integration, UE 5.8 build, PC/mobile client test or live provider sandbox was created or tested.

The actual backend schema and current code must be inspected before implementation. Conceptual table/API names above are proposals only.

## 22. Official references

1. Valve, Steam Inventory Service: https://partner.steamgames.com/doc/features/inventory
2. Valve, Steam Inventory Schema: https://partner.steamgames.com/doc/features/inventory/schema
3. Valve, ISteamInventory API: https://partner.steamgames.com/doc/api/isteaminventory
4. Valve, IInventoryService Web API: https://partner.steamgames.com/doc/webapi/IInventoryService
5. Epic, Player and Game Data Introduction: https://dev.epicgames.com/docs/epic-online-services/player-and-game-data/introduction
6. Epic, EOS Stats Interface Reference: https://dev.epicgames.com/docs/epic-online-services/player-and-game-data/stats-interface/stats-reference
7. Epic, EOS Stats Guide: https://dev.epicgames.com/docs/epic-online-services/player-and-game-data/stats-interface/stats-guide/stats-intro
8. Epic, EOS Player Data Storage Overview: https://dev.epicgames.com/docs/epic-online-services/player-and-game-data/player-data-storage-interface/player-data-storage-overview
9. Epic, EOS Player Search and Data Rights: https://dev.epicgames.com/docs/epic-online-services/player-and-game-data/player-search

---
**End of Research 018.**
