# Cosmetic catalog schema foundation

## Scope

Migration `075_cosmetic_definitions.sql` introduces a provider-neutral, appearance-only cosmetic catalog and an extensible category dictionary.

The initial categories are:

- `character_outfit`: one complete character outfit, not independently tradable clothing parts.
- `weapon_finish`: an appearance-only firearm finish.
- `melee_finish`: appearance-only knife and other melee-weapon models/finishes. Melee gameplay parameters remain in the authoritative gameplay domain.
- `spray`: a visual spray/graffiti item used in a match.
- `sticker`: decorative stickers for supported weapons/items.
- `weapon_charm`: decorative weapon charms.
- `gloves`: appearance-only character gloves.
- `profile_background`: profile background art.
- `avatar_frame`: decorative avatar frame.
- `player_emblem`: profile emblem.
- `player_title`: display title.
- `medal`: visual commemorative/profile award.

Future cosmetic families can be introduced by adding a reviewed row to `cosmetic_categories`; the `cosmetic_definitions` schema does not need a new CHECK constraint or table alteration for each category. Category creation remains migration-controlled, not client-controlled.

A category with `is_active = false` is unavailable for new grants, even if an individual definition remains active. Deactivating a category does not delete definitions or existing owned instances; it blocks new issuance for every definition in that category. The inventory grant lock takes a shared lock on both the active definition and its category so category deactivation cannot race a grant.

This is a catalog of cosmetic definitions, not a complete implementation of every feature seen in CS2 or PUBG. Player ranks, competitive rating, account progression, seasons, achievements, battle passes, and statistics are separate domain systems and are not represented as cosmetic categories here. Containers/cases and keys are inventory/economy objects, not cosmetic definitions.

The catalog deliberately has no damage, recoil, accuracy, penetration, movement, health, armor, or other gameplay-stat columns. A cosmetic category or definition cannot grant gameplay modifiers through this schema.

`presentation_key` is a stable internal asset/presentation identifier. It is not a client-supplied path or URL.

## Steam Market boundary

`steam_market_eligible` is an internal catalog allowlist flag only. Setting it to true does not configure Steam Inventory Service, enable Steam Community Market trading, establish Valve approval, create an owned Steam item, or verify ownership.

The Steam ItemDef mapping, trusted Steam inventory adapter, owned item instances, account binding, inventory reconciliation, market-sale invalidation, and cross-platform entitlement projection are not implemented by this migration.

## Access control

The API runtime role receives SELECT only on `cosmetic_categories` and `cosmetic_definitions`. Runtime workers and maintenance receive no access. Catalog changes are performed through reviewed migrations by the migrator role, not through client-controlled API writes.

## Validation

The PostgreSQL integration test applies the migration twice, verifies the seeded categories including sprays, verifies accepted cosmetic definitions, rejects unknown categories through the foreign key, rejects invalid name/key values, and checks the exact definition column set. The CI runtime-role verifier checks read-only API grants and denies catalog writes to runtime identities.

This is a schema foundation, not a purchase, inventory, ranking, battle-pass, or marketplace implementation.
