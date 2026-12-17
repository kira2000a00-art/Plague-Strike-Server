# Containment versioned catalog persistence

**Status:** backend foundation implemented in this change; runtime API exposure and Dedicated Server transport integration are separate follow-up work. No gameplay simulation is implemented here.

## Scope

The Backend stores immutable, versioned Containment content definitions and match-level hero selections. It does not simulate the Dota-like map, lane movement, creep AI, boss AI, combat, XP, currency, item effects or match ticks. Those remain authoritative on the Dedicated Server.

## Catalog model

- A catalog release is identified by catalog_release_id, playlist containment and an integer version.
- Releases move from draft to published, then optionally retired. Published definitions cannot be edited or deleted. Retired releases remain readable by matches that were already assigned to them.
- Entries use stable IDs and JSONB definitions, grouped into hero, ability, item, map, creep, neutral_camp and boss.
- A published release must contain one map, exactly two base IDs and three lane IDs, plus jungle zones, neutral camps and a boss encounter.
- Every hero references abilities in the same release. Item recipes reference item components in the same release, use positive component quantities and non-negative currency costs, and must form an acyclic dependency graph.
- Numerical balance fields remain content data; this schema does not invent HP, damage, XP, currency, spawn intervals, item counts or prices.

## Match binding and hero picks

- Each match may be bound to one published catalog release before match start.
- Each roster account may select one hero, and each hero may be selected by only one account across the entire match.
- Database unique constraints enforce both limits. Store operations additionally serialize picks per match; concurrent duplicate picks cannot both succeed.
- Picks reference the match's assigned catalog release and immutable ten-player roster. Retiring a release does not invalidate matches already bound to it. Picks cannot be updated or deleted.
- Picks and catalog assignment are accepted only while the match is allocation_pending or allocated; they close when the match starts.
- The exact pick timer, pick order, blind/visible draft behavior, reconnect policy and public HTTP route are not defined here. The store is an internal persistence component, not a public client API.

## Storage tables

| Table | Purpose |
|---|---|
| game_catalog_releases | Versioned Containment release lifecycle |
| game_catalog_entries | Hero, ability, item, map, creep, neutral-camp and boss definitions |
| matchmaking_match_catalogs | One published catalog release bound to a match |
| matchmaking_match_hero_picks | Immutable, match-wide unique hero selections |

## Dedicated Server contract boundary

The Dedicated Server loads the catalog version assigned to its match and remains authoritative for all runtime state. The Backend persists the selected hero and catalog version, but it must not accept client-submitted combat, XP, currency, item ownership or creep rewards as trusted values. A later authenticated internal route must expose catalog loading and hero-pick operations only to the trusted match server; this change deliberately does not expose these methods through public HTTP routes.
