# Containment Hero, Match Progression and Item Recipe Architecture

**Status:** approved product direction for architecture; implementation is not present unless explicitly identified below. This document records the agreed direction and the backend/game-server work required next. It does not finalize balance numbers, item content, or every match rule.

## 1. Product direction

Containment remains the official Competitive 5v5 playlist. Its gameplay direction is a competitive hero-based shooter combining the tactical shooting foundation of a round-based FPS with hero selection, in-match progression and item builds inspired by broad genre conventions found in Deadlock, Dota 2 and the Warcraft 3 mode for CS 1.6. This is an original Plague-Strike-Zombie design, not a copy of those games.

The current backend's Mutation Wars naming is being migrated to the official playlist identifier `containment` by the separate Containment rename change. Do not add new runtime dependencies on `mutation-wars`.

## 2. Hero selection and team composition

Agreed rules:

- A 10-player match contains two teams of five.
- All ten players choose from one shared playable-hero roster.
- A hero may be selected by only one player in the entire match. Uniqueness is match-wide, not merely team-wide.
- Hero choice is independent of team assignment and character faction/type. Either team may contain any mix of human operators, infected characters and mutants; a team may consist entirely of one type.
- Players choose the character they prefer. The matchmaking system must not impose a mandatory melee/ranged split or role composition.
- The selected hero is bound to that player for the match, subject to a separately specified reconnect/recovery policy.

Backend requirements:

- Treat hero IDs as stable catalog identifiers, not display names.
- Enforce match-wide uniqueness atomically in trusted server-side persistence/selection logic. Concurrent pick requests for the same hero must result in at most one successful reservation.
- Validate that the hero is selectable in the catalog release assigned to that match.
- Persist the final player-to-hero assignment with the immutable ten-player match roster or a transactionally linked match-pick record.
- Never trust a client-only uniqueness check.
- Selection order, pick timer, pick phase transitions, draft visibility, late-join behavior and reconnect handling remain to be specified before endpoint/schema implementation.

## 3. Hero and ability catalog

Each hero is expected to have versioned data for:

- Stable hero ID, display metadata and presentation references.
- Base attributes and progression rules.
- Ability IDs, ability parameters, cooldown/resource rules and upgrade paths.
- Weapon/attack compatibility and combat tags.
- Valid item interactions and any explicit restrictions.

Exact hero count, hero names, role taxonomy, HP, damage, movement values, ability counts and upgrade values are not approved yet. Do not seed invented balance values as production defaults.

Catalog releases must be immutable once assigned to a live match. A match should record the hero/ability catalog version it uses so that later balance patches do not rewrite historical match interpretation. The Dedicated Server must validate and execute gameplay-critical ability effects; the public client may request an action but cannot authoritatively decide its success, damage, cooldown, target, range or resulting state.

## 4. In-match progression, creeps and economy

Agreed product direction:

- Matches include creep farming as a source of in-match progression.
- Players gain experience and in-match currency through the match economy.
- Heroes develop during the match, and their build can change their effectiveness.
- This is match-local progression; exact persistence of long-term account progression has not been decided.

Authority split:

- The Dedicated Server is authoritative for creep spawning/state, last-hit or reward attribution, XP, currency, level-ups, ability upgrades, item purchases, item combinations, combat effects and match-end snapshots.
- Clients send player intent only. They must not submit trusted XP, currency, creep rewards, item ownership, damage or level values.
- Backend services persist versioned catalog data, validate trusted match lifecycle/result submissions, and may store compact match-end progression/stat snapshots for audit and player history.
- Do not write every high-frequency combat tick to PostgreSQL. Use server-local authoritative simulation and bounded, authenticated, idempotent result/event handoff where persistence is required.
- Reward/result ingestion must be bound to the authenticated Dedicated Server, match ID, roster and catalog versions; duplicate submissions must not duplicate rewards or statistics.

The exact creep types, spawn schedule, reward formulas, XP curve, currency sources, shop access rules, buy phases and death/respawn rules remain open design items.

## 5. Item catalog, components and recipes

Agreed product direction:

- Containment uses a Dota-like item-building system rather than only standalone one-click stat purchases.
- Players may buy recipe components separately over the course of a match.
- When all required components and any recipe cost are satisfied, the server can automatically combine them into the resulting item.
- Intermediate upgrades and multi-stage recipes are supported.
- Completed items may grant passive or active effects and may change a hero's build.
- Items should include situational/counter-build choices.
- Inventory capacity/slots are intended to be limited, but exact slot count and special storage rules are not approved.
- Item names, artwork, mechanics and numerical values must be original to Plague-Strike-Zombie. Do not copy Dota 2/Deadlock item names, icons, descriptions or exact item implementations.

Recipe model requirements:

- Every item and recipe has a stable ID and immutable catalog version.
- A recipe declares its output item, required component quantities and any additional currency cost.
- Recipe dependencies must be acyclic; reject circular recipes at catalog publication/validation time.
- The server owns purchase validation, component consumption, auto-combine, inventory capacity checks, stacking, active-item cooldowns and effect execution.
- A combine operation must be atomic: components are consumed and the output item is granted exactly once, or the entire operation rolls back.
- Retries must be idempotent and must not duplicate components, currency or output items.
- The catalog must define whether components are retained, consumed, upgraded or refunded for each recipe; do not infer these rules from display text.
- Balance patches publish a new catalog version and do not mutate the recipe definitions used by an active match.

Possible item families (labels are provisional, not a finalized taxonomy): weapon/offense, vitality/defense, ability/spirit, mobility/utility and situational/legendary items. The previously discussed target of 240 items was only an illustrative proposal and is not approved as a required launch count.

## 6. Shooting and hero durability

Containment remains a shooter. Weapon handling, aim, positioning, map knowledge and team coordination must remain meaningful alongside abilities and item builds.

- Do not introduce an arbitrary short weapon range cutoff solely to protect melee heroes. Weapons must remain capable of threatening targets at long map distances where line of sight and weapon behavior allow it.
- Melee-oriented heroes need counterplay through approach tools, positioning, cover, timing and ability windows; they must not receive unconditional immunity to firearms.
- Ranged heroes need counterplay when flanked or engaged at close range.
- A melee/ranged role quota is not part of the agreed selection rules.
- HP scaling by level, armor/damage mitigation, weapon damage curves, falloff, penetration, headshot multipliers and exact time-to-kill targets remain unapproved balance decisions. Do not adopt the sample HP figures from the discussion as implementation requirements.

## 7. Competitive integrity and anti-cheat boundaries

- Matchmaking remains 5v5 and must form complete matches only.
- Hero selection uniqueness and all match state transitions are server-enforced.
- Dedicated Server validates ability activation, cooldowns, costs, target eligibility, distances, line of sight, damage, creep rewards, XP, currency, inventory ownership, recipe completion and item effects.
- Backend accepts match completion/progression only from the trusted match server lifecycle path; never from a public client route.
- Catalog versions used by the match are recorded for reproducibility.
- Competitive MMR/rank policy remains its own domain. This document does not authorize MMR changes based on hero pick, item purchases, farming totals or individual combat stats.

## 8. Backend vs Dedicated Server responsibilities

| Concern | Backend | Authoritative Dedicated Server |
|---|---|---|
| Hero/item/ability catalog | Store, version, publish and expose approved catalog releases | Load and validate the match-assigned release |
| Hero selection | Persist match assignment; enforce atomic match-wide uniqueness if selection is backend-mediated | Validate selection phase and current match state |
| Team composition | Preserve the two 5-player teams without faction/role restrictions | Enforce match roster and gameplay team state |
| Creeps and farming | Persist compact trusted match summary if needed | Simulate creeps, rewards, XP and currency |
| Levels and abilities | Store catalog/progression definitions and trusted final summary | Apply XP, level-ups, upgrades, cooldowns and effects |
| Items and recipes | Store versioned definitions and recipe graph | Validate purchases, consume components, combine and execute effects |
| Combat | Store trusted match outcome/stat summary | Simulate shooting, damage, health, armor, movement and ability combat |
| Competitive rating | Apply the separately approved rating policy to trusted match outcomes | Submit authenticated match completion and outcome |

The Backend must not become a real-time combat simulation service. The Dedicated Server must not rely on client-authoritative gameplay values.

## 9. Implementation sequence

The following is the recommended implementation order; none of these steps is claimed complete by this document:

1. Finalize the hero selection lifecycle and reconnect behavior; define catalog release IDs and match roster persistence.
2. Implement versioned hero/ability catalog storage and validation, with migration and tests.
3. Implement match-wide unique hero selection with atomic concurrency tests.
4. Define the Dedicated Server protocol for trusted catalog loading and hero selection.
5. Define creep, XP, currency and level progression rules; implement gameplay simulation in the Dedicated Server, not in the Backend.
6. Define the item schema and acyclic recipe graph; implement versioned catalog persistence and validation.
7. Implement server-authoritative purchase, component consumption and atomic auto-combine operations with replay/concurrency tests.
8. Add authenticated, idempotent match-end progression snapshots and audit boundaries only after the server event contract is finalized.
9. Integrate the existing Competitive matchmaking, MMR and calibration systems without mixing Community Server outcomes into official Competitive results.
10. Run PostgreSQL 19 migrations, typecheck, build, unit/integration tests, runtime-role verification and CI before claiming completion.

## 10. Explicitly unresolved

The following must not be silently guessed or encoded as final game rules:

- Hero roster size, hero names, faction lore and character visuals.
- Pick order/timer, whether picks are blind or visible, and reconnect/abandon behavior during selection.
- Ability count, cooldowns, costs, targeting and upgrade choices.
- Creep types, spawn cadence, XP/currency formulas and match duration.
- HP growth, armor, damage, weapon falloff/penetration and target time-to-kill.
- Shop access timing, item slots, stacking, selling/refunds, death drops and item loss.
- Recipe prices, component counts, final item count and legendary item mechanics.
- Whether any account-level unlocks or persistent progression exist.
- The exact API and database schema for these systems.

Until those contracts are decided, the safe backend change is architecture documentation and contract planning, not speculative production migrations or placeholder runtime systems.
