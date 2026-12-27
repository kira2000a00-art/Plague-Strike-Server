# Player progression, rewards, inventory and economy — domain map

## Purpose and status

This document records the systems that the Plague-Strike Zombie backend must accommodate from the beginning. It is an architecture boundary and implementation plan, not a claim that these systems are already implemented.

The design must support PC/Steam and mobile clients while keeping the backend authoritative. Client-reported ownership, balances, rank, XP, match outcomes, case-opening results, and marketplace state are never trusted without server/provider verification.

## Domain boundaries

### 1. Cosmetic catalog
Canonical definitions for appearance-only items: complete character outfits, firearm finishes, knife and other melee-weapon finishes/models, sprays/graffiti, stickers, weapon charms, gloves, profile backgrounds, avatar frames, player emblems, player titles, and visual medals.

Knife and other melee-weapon cosmetic models/finishes belong in the cosmetic catalog; damage, attack speed, range, hitboxes, and other melee gameplay parameters remain server-authoritative gameplay data. A cosmetic definition must not carry gameplay modifiers. Cosmetic presentation must not modify damage, recoil, accuracy, penetration, movement, health, armor, hitboxes, or competitive rating.

### 2. Player inventory and ownership
A future inventory domain must distinguish:
- catalog definition (what an item is);
- owned item instance (which exact item a player owns);
- entitlement/source (Steam Inventory Service, PSZ grant, or approved mobile store purchase);
- item state (available, equipped, listed/locked, consumed, revoked);
- audit history and idempotent grant/revoke operations.

The authoritative ownership record must be reconciled with the trusted provider where applicable. A client inventory screen is presentation only.

### 3. Equipment and loadout
A player may equip only owned, active, compatible cosmetic instances into supported slots. Equip requests must be server-validated for ownership, category/slot compatibility, restrictions, and concurrency. A loadout is not a source of gameplay-stat changes.

### 4. Containers, keys and opening
Cases/containers and keys are inventory/economy objects, not cosmetic categories. Opening must be a server-authoritative transaction with a unique request ID, idempotent replay behavior, atomic consumption/grant, auditable outcome, and protection against duplicate rewards. The client must never choose or submit the reward outcome.

### 5. Economy and payments
Keep wallet/ledger, purchase intents, provider receipts, refunds, grants, and reconciliation separate from catalog definitions. Every economic mutation must be transactional, idempotent, auditable, and protected against replay/duplicate processing. Steam, Google Play, and Apple payment/provider integrations require independent verification and platform-specific rules.

### 6. Trading and marketplace
Trading eligibility is a policy decision per item and provider, not implied by a catalog flag. Steam Community Market integration requires Steamworks configuration and provider-side ownership/eligibility checks. Listing, sale, cancellation, and external market reconciliation must update PSZ entitlement state safely. Do not promise bank withdrawal or cross-platform tradability.

### 7. Competitive ranks and rating
Competitive rating/rank is a progression result, not a cosmetic item. It must be calculated from validated match results under a versioned rating policy. Rank history, season placement, inactivity/decay rules (if ever selected), placement matches, party restrictions, and anti-abuse checks must be separate from cosmetic inventory. Rank badges/frames are presentation only.

### 8. Account level and XP progression
Account XP is separate from competitive rating. XP awards must come from validated server-side events and use idempotent award records. Define caps, eligible events, anti-farming controls, and progression curve before implementing reward grants.

### 9. Seasons
Season configuration, start/end boundaries, season-specific rating snapshots, rewards, and archived history must be versioned. Season rollover must be repeatable and safe under retries. Historical rank/results must not be overwritten by a new season.

### 10. Battle pass
A battle pass is a season-linked progression track with free and premium reward tracks, XP thresholds, claim state, entitlement verification, and immutable reward history. Premium access must be verified by the relevant payment/provider system. Claiming rewards must be atomic and idempotent.

### 11. Achievements and missions
Achievement/mission definitions must be versioned. Progress should derive from trusted gameplay events, not client-submitted counters. Completion and reward grants must be idempotent and auditable. Daily/weekly reset windows must use server time and explicit timezone policy.

### 12. Statistics and history
Separate raw validated match/event records from derived aggregates and public profile summaries. Define retention, privacy, correction/rebuild, and anti-cheat invalidation behavior. Never let clients directly write authoritative statistics.

### 13. Profile presentation
Profile backgrounds, avatar frames, emblems, titles, medals, rank display, season history, and selected public statistics are presentation/projection data. The profile view must not become the source of truth for ownership, rank, or statistics.

## Cross-cutting requirements

- Server authority: client sends intent; server validates identity, ownership, eligibility, state, rate limits, and request freshness.
- Idempotency: economic actions, grants, claims, case openings, and season transitions require stable request/event identifiers and safe replay semantics.
- Auditability: record actor, source, reason, correlation ID, and before/after state for sensitive mutations.
- Least privilege: API, matchmaking, economy, progression, and maintenance workers receive only the database permissions they need.
- Concurrency: use database constraints/transactions and explicit locking or compare-and-swap semantics where competing actions can mutate the same entitlement.
- No pay-to-win: monetized cosmetics do not alter gameplay performance or competitive rating.
- Cross-platform entitlements: link verified platform identities to a canonical PSZ account; provider ownership remains independently verifiable.
- Capacity: design for horizontal scaling, but do not claim a CCU target until realistic load and failure testing has been completed.

## Implementation sequence

1. Complete and validate the cosmetic catalog/category dictionary.
2. Design canonical account inventory, item instances, grants, revocations, and equip/loadout constraints.
3. Design transactional economy ledger, purchase intents, provider receipts, refunds, and reconciliation.
4. Add containers/opening only after inventory and transaction primitives exist.
5. Add trusted match-result ingestion, statistics, XP, achievements, and missions.
6. Add competitive rating and season lifecycle.
7. Add battle-pass tracks and reward claims.
8. Integrate Steam/Google/Apple provider flows and marketplace capabilities only after provider requirements are verified.

Each step requires its own schema, tests, role grants, threat review, and CI validation. This document does not authorize production deployment, live provider calls, paid resources, or a claim of 100k-CCU readiness.
