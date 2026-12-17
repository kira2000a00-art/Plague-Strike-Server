# Cosmetic catalog schema foundation

## Scope

Migration `046_cosmetic_definitions.sql` introduces a provider-neutral catalog of cosmetic definitions:

- `character_outfit`: one complete character outfit, not independently tradable clothing parts.
- `weapon_finish`: an appearance-only finish for a weapon.

The table deliberately has no damage, recoil, accuracy, penetration, movement, health, armor, or other gameplay-stat columns. A market-eligible catalog row therefore describes appearance only; this schema does not provide a mechanism for applying gameplay modifiers.

`presentation_key` is a stable internal asset/presentation identifier. It is not a client-supplied path or URL.

## Steam Market boundary

`steam_market_eligible` is an internal catalog allowlist flag only. Setting it to true does not configure Steam Inventory Service, enable Steam Community Market trading, establish Valve approval, create an owned Steam item, or verify ownership.

The Steam ItemDef mapping, trusted Steam inventory adapter, owned item instances, account binding, inventory reconciliation, market-sale invalidation, and cross-platform entitlement projection are not implemented by this migration.

## Access control

The API runtime role receives SELECT only on `cosmetic_definitions`. Runtime workers and maintenance receive no access. Catalog changes are performed through reviewed migrations by the migrator role, not through client-controlled API writes.

## Validation

The PostgreSQL integration test applies the migration twice, verifies both supported categories, rejects invalid category/name/key values, and checks the exact catalog column set. The CI runtime-role verifier also checks the API's read-only grant and denies catalog writes to runtime identities.

This is a schema foundation, not a purchase, inventory, or marketplace implementation.
