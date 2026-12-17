# 067 — Cosmetic item ownership and Steam Community Market boundary

## Status

Architecture proposal only. This document does not enable Steam Inventory Service, publish ItemDefs, create Steam Community Market listings, grant items, or implement inventory synchronization.

The product direction approved for this design is:
- character cosmetics are complete predefined outfit skins, not independently mix-and-match clothing pieces;
- weapon skins change appearance only and never gameplay attributes;
- gameplay-affecting weapons, equipment, grenades, and progression advantages are not market-tradable;
- Steam Community Market is the intended secondary marketplace for eligible cosmetic item instances on the Steam platform;
- the same PSZ account may access supported cosmetics across PC and mobile, subject to platform identity linking, store policies, Steamworks capabilities, and final platform review.

Steam Market eligibility is not guaranteed merely by setting an item flag. The Steamworks partner must configure and enable the Inventory Service and satisfy Valve's applicable requirements. This proposal does not claim approval or production access.

## Product and item model

Separate a canonical PSZ cosmetic definition from an individual owned item instance.

A canonical definition describes immutable game content:
- `product_id` / `cosmetic_definition_id`: stable PSZ identifier;
- category: `character_outfit`, `weapon_finish`, or another explicitly approved cosmetic category;
- compatible character/weapon identifiers;
- asset/content version and presentation metadata;
- gameplay modifier set, which MUST be empty for marketable cosmetics;
- provider mappings such as Steam `itemdefid`.

An owned instance describes a particular copy:
- PSZ internal item-instance identifier;
- canonical cosmetic definition;
- ownership authority/provider;
- Steam AppID, SteamID binding, Steam item instance ID and ItemDef ID when Steam-backed;
- last verified ownership state and verification timestamp;
- lifecycle state such as active, unavailable, pending reconciliation, or revoked.

Do not treat the cosmetic definition as proof that an account owns an instance. Multiple users may own separate instances of the same definition.

## Authority boundaries

For Steam-marketable instances, Steam Inventory Service is the authority for current Steam item ownership and market/trade transfer state. PSZ PostgreSQL stores a synchronized, auditable projection, not an independent right to keep using an item after Steam has transferred it away.

The backend must:
1. authenticate the player to a canonical PSZ `account_id`;
2. resolve the verified Steam identity linked to that account;
3. query Steam inventory only from trusted backend infrastructure using the publisher API key with Economy permissions;
4. validate the returned AppID, SteamID, item instance ID, ItemDef ID, quantity, and relevant item state against the server-owned mapping;
5. synchronize the projection transactionally and record the observation time/source;
6. permit equip/use only when the item is currently verified as owned by the linked Steam identity and is eligible for use.

Never accept a client-supplied SteamID, Steam item instance ID, ItemDef ID, marketability flag, or ownership assertion as authoritative. Never embed publisher API keys in Unreal clients, mobile apps, downloadable configuration, logs, or crash reports.

Steam's `IInventoryService/GetInventory` is a privileged server API and must only be called from secure server infrastructure. The Steam client `ISteamInventory::GetAllItems` is useful for client inventory display, but client data alone must not authorize server gameplay.

## Cross-platform use

A PSZ account can link a Steam identity using the existing verified identity-linking flow. For a Steam-backed marketable item to be usable on Android or iOS:
- the player must authenticate to the same canonical PSZ account;
- that account must have the same verified Steam identity linked;
- the backend must verify current Steam ownership before authorizing the cosmetic;
- the mobile client receives only the normalized cosmetic entitlement/presentation data needed to render the item.

If the player has no linked Steam identity, Steam Market items are not assumed to belong to that PSZ account. Do not silently attach an item based on email, display name, device, or a client-provided SteamID.

This cross-platform display/use model is conditional on Steamworks terms and the rules of each mobile distribution platform. It does not imply that Steam Wallet funds, Steam purchases, or Steam Market checkout can be embedded in a mobile app. Mobile purchase channels remain separate from Steam Market ownership.

## Marketability policy

Only approved cosmetic definitions may map to Steam ItemDefs configured as marketable/tradable. The server-owned catalog must explicitly allowlist those definitions.

The following are not marketable:
- weapons as gameplay entities;
- ammunition, grenades, mines, shields, equipment, consumables with gameplay effects;
- ranks, matchmaking access, progression, account boosts, or competitive advantages;
- currency and any entitlement whose transfer would alter gameplay balance.

A character outfit is a single cosmetic entitlement/instance. Do not split its shirt, trousers, boots, gloves, helmet, or other components into independently tradeable pieces under this product direction.

A weapon finish is a cosmetic applied to a compatible weapon definition. It must not modify damage, recoil, accuracy, penetration, rate of fire, movement, sound information, hitboxes, or any other competitive parameter.

## Ownership synchronization and stale data

Steam inventory can change outside the game when an item is sold or traded. The PSZ projection can therefore become stale.

Required behavior:
- refresh inventory when a player opens inventory/equip flows and when the backend detects a relevant ownership-sensitive action;
- use bounded refresh frequency and caching; Steam documents rate limits/cached responses for frequent `GetAllItems` calls;
- use server-side `GetInventory` for authoritative ownership checks where required;
- record last successful verification and expose stale/pending states internally;
- fail closed for a Steam-backed item when ownership cannot be established within the configured freshness policy;
- reconcile differences without deleting audit history;
- prevent a stale cache from authorizing a sold/transferred item indefinitely.

Do not invent a Steam push notification or instant market-sale webhook. Unless Valve provides and approves a suitable event mechanism for this app, design around secure server-side inventory refresh/reconciliation and explicitly measured freshness limits.

If Steam is unavailable, do not silently treat cached ownership as permanently current. Define an explicit degraded-mode policy before launch; competitive matches should not rely on unverified ownership for newly equipped marketable cosmetics.

## Item grants and duplicate prevention

Only trusted backend workflows may request explicit grants through privileged Steam Inventory Web API operations. Keep the Steam request identifier, PSZ grant request identifier, canonical account, SteamID, ItemDef ID, returned item instance ID, and result in an auditable record.

Use a durable idempotency key for each logical grant. Reuse the same key after uncertain responses. Do not issue a second grant merely because the first HTTP response was lost.

The game client must never grant arbitrary specific items. Steam documentation distinguishes trusted-server explicit grants from untrusted client-side operations.

## Failure and account-link handling

- If a Steam identity is unlinked, transferred, or replaced, invalidate cached Steam ownership authorization and require a fresh verification.
- If a Steam item disappears from the linked inventory, mark its PSZ projection unavailable after authoritative confirmation; do not delete the historical ownership/sync record.
- If an item instance appears under a different Steam identity, do not automatically transfer its PSZ ownership based on stale local state.
- If Steam verification is unavailable, return a retryable unavailable state; do not mint a replacement item.
- If ItemDef mapping is unknown, quantity/state is malformed, or AppID/SteamID does not match, quarantine the observation and alert operators.
- Account recovery and identity-link conflicts must use the existing audited account-linking controls; never merge accounts automatically.

## Implementation sequence

1. Confirm Steamworks partner access, app configuration, Inventory Service eligibility, and Valve's applicable Market/trading requirements.
2. Freeze canonical cosmetic catalog rules and the initial marketable allowlist.
3. Add provider-neutral cosmetic definitions and owned-instance projection without granting marketability by default.
4. Implement a Steam Inventory adapter with secure credential loading, bounded calls, timeouts, rate limits, and strict response validation.
5. Implement idempotent server-side grants and inventory reconciliation.
6. Add equip authorization that checks current verified ownership and cosmetic compatibility.
7. Add tests for sale/transfer after cached sync, stale cache, Steam timeout, duplicate grant response loss, account unlink/relink, wrong SteamID/AppID, unknown ItemDef, and concurrent inventory refresh.
8. Only after sandbox/partner testing and Valve approval, enable marketability for a small allowlisted cosmetic set.

## Explicitly not implemented

- No Steam Inventory Service configuration or ItemDefs.
- No Steam Community Market enablement or Valve approval.
- No Steam publisher API credentials or production configuration.
- No Steam inventory adapter, grants, ownership synchronization, or reconciliation worker.
- No cosmetic catalog, item-instance schema, equip authorization, or UI.
- No mobile client integration or platform-policy approval.
- No real-money withdrawal or conversion of Steam Wallet funds.
