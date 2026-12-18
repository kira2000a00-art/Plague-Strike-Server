# Competitive Containment — Backend Reset and Implementation Contract

**Status:** approved product direction for the Backend. This document supersedes the old Mutation Wars and hero/progression design documents. It is a requirements baseline, not evidence that the listed systems are implemented.

## 1. Product contract

- Official competitive mode: **Competitive Containment**.
- Canonical backend playlist ID: `containment`.
- Match format: 5v5, Humans versus Zombies.
- A match has two sides of five. The in-match round system swaps the sides after round 12; the Backend stores the match roster and final authoritative report, while the Dedicated Server runs the live round state.
- Round rules: MR12, first to 13 round wins; 12:12 enters MR3 overtime. Round timer 1:55, freeze/buy phase 15 seconds, C4 timer 40 seconds.
- The match contains no player infection/team conversion. A dead player is out for the remainder of that round.
- The old hero roster, unique hero draft, Dota-style lanes/jungle/creeps/bosses, XP progression and Dota-style item recipes are not part of this design.

## 2. Authority boundaries

### Dedicated Server — real-time authority

The Dedicated Server owns and validates:
- Movement, shooting, recoil, hit registration, damage, health, armor, weapons, grenades and abilities.
- Human/zombie class selection and class abilities during a match.
- C4 plant/defuse, round timers, round wins, side switching and overtime.
- In-match Dollars/Biomass economy, purchases, cooldowns, survival carry-over and all round-by-round state.
- Anti-cheat-relevant gameplay validation and the authoritative match report.

The Backend must not simulate every bullet, movement tick, ability tick or C4 state.

### Backend — durable account and competition authority

The Backend owns:
- Canonical accounts and linked platform identities.
- Party membership and queue lifecycle.
- Matchmaking policy, MMR/ranks/calibration, Low Priority isolation, ready checks and abandon sanctions.
- Dedicated Server registration, health, allocation and workload authentication.
- Match identity, immutable roster, match configuration/catalog version and trusted final result ingestion.
- Durable round summaries, per-player match statistics, match history, global sanctions, telemetry and audit records.
- Idempotency, replay protection and reconciliation for all durable state transitions.

A client must never be allowed to submit its own MMR, team, match result, economy balance, sanction state, server identity or player statistics as authority.

## 3. Matchmaking requirements

- Parties support up to five players. A party is an indivisible matchmaking unit; never split it to complete a match.
- Match formation creates exactly ten distinct accounts, five per side.
- Competitive matchmaking uses MMR/rank and the approved balancing policy; do not retain the current random 5+5 split as the final ranked policy.
- Initial calibration requires ten completed official Competitive Containment matches. Count completed matches, not wins. A trusted completed match counts for every roster account; cancelled, no-contest and pre-start failures do not count.
- Low Priority is an isolated queue of the same official Competitive Containment rules, maps and official Dedicated Server pool. It is not a separate gameplay mode.
- Ready check occurs before final match allocation/travel. Declines and timeouts must be handled idempotently.
- Abandon penalties are driven by trusted match lifecycle evidence and configured policy; client disconnect alone must not be treated as proof of intentional abandonment.
- Queue cancellation, ready-check response, party changes, allocation retries and penalties must be race-safe and idempotent.

Exact MMR formula, widening schedule, party rating treatment, ready-check duration, penalty ladder, regional fallback consent and Low Priority exit policy must be stored as explicit versioned configuration. Do not invent these values in code.

## 4. Persistence and service boundaries

### PostgreSQL 19 — durable source of truth

Persist canonical accounts, identity links, parties or party history where required, match records, immutable rosters, MMR/rating events, calibration counters, sanctions, match results, round summaries, per-player statistics, match history, catalog/config versions and audit records.

Use append-only or versioned event records for rating, sanctions, economy summaries and match results where replay/auditability matters. Use transactions and unique constraints to enforce one-time result processing and exact roster membership.

### Redis — ephemeral coordination

Add Redis for:
- Active party presence and short-lived party coordination.
- Matchmaking queues and temporary queue state.
- Ready-check state and bounded deadlines.
- Short-lived worker coordination, leases or caches where justified.

Redis is not the durable source of truth for MMR, sanctions, match history or completed results. PostgreSQL must be able to reconcile durable state after Redis loss or restart.

### Dedicated Server authentication

Reuse the existing HMAC/service-authentication and per-process credential foundations where compatible. Every match report must be bound to the allocated match, server instance and current process generation, have monotonic sequence/idempotency protection, and reject replay or conflicting retries.

The current lifecycle route stores only one terminal team outcome. Extend the report contract to persist the required round summaries and per-player statistics. Do not trust client-submitted results.

## 5. Cross-platform requirements

- Target platforms remain Windows PC, Android and iOS.
- Keep one canonical Plague-Strike account across platforms.
- Preserve existing Steam PC authentication and the Apple/Google native mobile authentication foundation until the final platform identity policy is validated.
- EOS is a planned integration, not a currently enabled login implementation. Do not claim it is wired into runtime without code and tests.
- The existing UE 5.8 authentication reference is not a compiled Unreal module and has not been device-tested.
- Platform-specific login, secure token storage, store policy and client travel must be verified separately on Windows, Android and iOS.

## 6. Existing repository baseline — verified from current `main`

### Reusable foundations

- Node.js 22 / TypeScript backend and PostgreSQL 19 migration/test pipeline.
- Steam authentication, canonical accounts, sessions, session rotation/revocation, CSRF and shared rate limiting.
- Apple/Google mobile authentication and provider identity linking.
- Player admission grants and Dedicated Server one-time redemption.
- HMAC service authentication, nonce replay protection and process-generation-bound Dedicated Server credentials.
- Dedicated Server registry, heartbeat, server allocation, provider-neutral provisioning/reconciliation workers and lifecycle control.
- Matchmaking ticket intake, ten-player match formation, atomic server allocation, trusted match start/lease renewal and terminal outcome persistence.

### Missing or incomplete for the approved design

- Redis integration.
- Party system (up to five) and party-safe matchmaking.
- MMR/ranks, rating calculation, balancing and calibration runtime.
- Low Priority queue isolation and its lifecycle.
- Ready check and abandon/decline penalty system.
- New team/side assignment and ranked balancing policy.
- Round-level result persistence and per-player K/D/A/statistics.
- Match history and competitive profile/stat APIs.
- Global sanctions and their audit/reconciliation lifecycle.
- Versioned Competitive Containment rules, weapon/equipment/zombie-class/economy configuration.
- Actual UE 5.8 client and Linux Dedicated Server integration, packaged builds and live end-to-end tests.
- Production hosting provider, production database, credentials, deployment, monitoring and operational spend limits.

The current matchmaking implementation is only a foundation: the existing ticket contract explicitly excludes parties, MMR, latency policy, priority queues and region fallback. The current result contract stores only a terminal team outcome, not round scores or per-player statistics.

## 7. Required implementation order

1. Stabilize the current `main` baseline with manual source, migration and test review. GitHub Actions CI is intentionally paused until 1 January 2027 because the configured monthly Actions budget is exhausted; do not rerun workflows or treat CI as available before that date. On or after 1 January, first verify the actual billing reset and available Actions budget, then investigate the latest failed CI run before relying on CI results.
2. Replace the old Mutation Wars playlist terminology with the canonical `containment` ID using a forward migration. Historical migrations remain immutable.
3. Reconcile the existing ticket/match/allocation code with the new 5v5 Humans-versus-Zombies contract. Preserve transactional formation and allocation primitives; replace incompatible policy.
4. Implement Redis-backed party coordination and party-safe queue intake, with PostgreSQL durability and recovery.
5. Implement Competitive MMR/ranks/calibration, team balancing and isolated Low Priority.
6. Implement ready checks, queue lifecycle and abandon/decline sanctions.
7. Extend trusted Dedicated Server reports and PostgreSQL persistence for round summaries, player statistics and match history.
8. Add versioned gameplay/rules configuration and global sanctions/audit surfaces.
9. Integrate and test UE 5.8 clients and Linux Dedicated Servers on Windows, Android and iOS account flows.
10. Select a hosting provider and enable production provisioning only after explicit cost limits, spend controls, monitoring, backup/restore and recovery procedures are verified.

## 8. Engineering rules

- One implementation module per change; complete source files, migrations and tests.
- Never modify an applied historical migration; add forward migrations.
- Every server/client boundary must validate ownership, match assignment, process generation, request sequence, state, expiry and idempotency. `HasAuthority()` alone is not a security design.
- Mark status precisely: documented, implemented, type-checked, CI-verified, device-tested or production-tested. These are different states.
- No production provider, paid resources or recurring server spend without an explicit decision.
- Keep Git history. Remove superseded material from the active development line through reviewed commits; do not rewrite repository history.
