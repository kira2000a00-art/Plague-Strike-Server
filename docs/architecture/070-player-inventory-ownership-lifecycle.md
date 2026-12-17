# 070 — Player inventory and ownership lifecycle

## Status

Architecture specification plus PostgreSQL persistence, a trusted mutation store, an authenticated internal command gateway, and a dedicated loopback-only HTTP worker process. Migrations 047–065 create owned instances, event history, an idempotency ledger, append-only ledger triggers, deferred state/event consistency guards requiring exactly one matching event and one version increment per state transition, explicit per-item event versions with a fail-closed historical backfill (timestamps are used only to reconstruct legacy order, never to match runtime transitions; the append-only row trigger is disabled only inside the locked migration transaction and restored before commit), deferred grant/revoke tuple checks tying each operation to its item and audit event (including actor/reason metadata), immutable ownership identity/provenance guards, guards against version/timestamp-only updates, and a database-level prohibition on purchase-origin grants until verified commerce exists, canonical JSONB request-payload checks against persisted item/event/operation fields, and a narrowly scoped SECURITY DEFINER function that serializes grants against concurrent cosmetic deactivation. `PostgresPlayerInventoryStore` implements transactional PSZ grant/revoke operations with exact-payload replay checks. `createPlayerInventoryCommandGateway` composes the existing HMAC service authenticator with operation-specific principal permissions and an explicit principal policy; actor kind and actor ID are derived from the authenticated principal, and caller-supplied actor fields are rejected. Purchase-origin grants are rejected by both the store and database until a verified commerce workflow exists. The gateway is wired to a dedicated loopback-only worker process with a strict internal POST route, HMAC headers, a separate PostgreSQL pool, a dedicated systemd unit, and systemd-loaded database/HMAC credentials. The worker currently permits only configured PSZ system grants (reward/case/compensation); admin revocation is deliberately disabled in its process policy. The process and DB login are deployment templates only: no client-facing inventory routes, production credentials, deployed database grants, Steam ItemDefs, payment flows, or marketplace integration are included. The repository defines a separate `psz_runtime_inventory_worker` role with narrowly scoped table grants plus EXECUTE on only the catalog activation-lock function. No runtime role receives EXECUTE on the boolean Steam-inventory guard; the SECURITY DEFINER identity-delete trigger invokes it internally, and the API role receives no inventory table reads. The inventory worker receives column-level INSERT only for item ID, account, cosmetic, origin, and grant idempotency key; `ownership_authority` defaults to `psz` and cannot be set by that role. It has no SELECT or UPDATE privilege on owned-item projections: the current worker is grant-only. Migration 061 additionally rejects lifecycle updates to Steam-authoritative rows at the database trigger layer, independent of application checks; migration 062 guards Steam identity deletion while any Steam-owned inventory row remains; migration 063 requires a linked Steam identity before inserting a Steam-owned projection and serializes insertion against unlink through the canonical account-row lock. Migration 064 runs deferred integrity-trigger queries as fixed-search-path SECURITY DEFINER functions so the grant-only worker does not need broad SELECT privileges. Migration 065 fails closed if pre-existing Steam-owned projections lack a linked Steam identity. A future administrative revoke flow must use a separately provisioned DB role and gateway policy. CI verifies the column privilege boundary and attempts direct SQL under the restricted worker login. These grants are configuration only until an operator applies the runtime-role script to a target database. The cosmetic catalog in migration 046 remains a separate read-only definition catalog.

## 1. Core distinction

The system must keep these records separate:

1. **Definition** — what an item is, identified by `cosmetic_definitions.cosmetic_id`.
2. **Owned instance** — one particular copy/entitlement owned by a canonical PSZ account.
3. **Provider evidence** — a verified Steam/store/provider record that supports or constrains the ownership claim.
4. **Loadout assignment** — the player's current selection of an owned, compatible instance for a supported slot.
5. **Audit event** — an immutable record of a grant, revoke, consume, transfer, lock, unlock, equip, or reconciliation decision.

A catalog row never proves that a player owns an item. A client-submitted item ID, inventory screenshot, SteamID, receipt string, or claimed balance is not ownership evidence.

## 2. Canonical account boundary

All PSZ progression and inventory views are associated with the canonical `accounts.account_id`. Platform identities remain in `account_platform_identities`; they are login identities, not inventory owners and not transferable item identifiers.

An account-link operation must not merge inventories. If a platform identity is already linked to another PSZ account, the existing identity-conflict policy applies; support must not silently move items between accounts.

A Steam identity cannot be unlinked while **any** `player_inventory_items` row for that account has `ownership_authority = 'steam'`, regardless of lifecycle state (`available`, `locked`, `consumed`, or `revoked`). This deliberately preserves the SteamID-to-account association for historical as well as currently usable provider-owned instances. Migration 057 defines a narrowly scoped boolean `SECURITY DEFINER` helper that locks the canonical account row while checking; runtime roles receive no EXECUTE permission on it. Migration 062 invokes that helper from a `SECURITY DEFINER` DELETE trigger and rejects deletion while Steam-authoritative inventory exists. Migration 063 uses a matching account-row lock before allowing Steam-owned inventory insertion, closing the insert-versus-unlink race at the database boundary. Migration 065 fails closed if legacy Steam-owned rows already exist without a linked Steam identity. This guard verifies that a Steam identity is linked, but it does not independently validate Valve inventory evidence or prove that a supplied provider item instance belongs to that exact SteamID. A future importer must derive the canonical account from the verified SteamID server-side, fetch provider inventory for that same SteamID, and never accept account ownership from a game client; the importer is not implemented by this PR. The unlink transaction consumes the verified challenge and returns a conflict without deleting the identity or writing an `unlinked` audit event. The API role has no UPDATE privilege on `account_platform_identities.provider_subject`; account-scoped advisory locks serialize supported link/unlink operations, and DELETE itself acquires the row lock. A future Steam importer/reconciler must derive the canonical account from the verified SteamID and rely on the database trigger's canonical account-row lock when inserting; it must also verify the provider item belongs to that same SteamID. The provider import flow is not implemented by this PR.

## 3. Ownership authority and provider separation

The future inventory service must distinguish internally granted PSZ items from externally provider-managed items.

- **PSZ-issued items:** the backend's transactional ownership ledger is authoritative. Grants and revocations must be created only by trusted server-side workflows.
- **Steam-managed items:** Steam Inventory Service/provider evidence must be verified server-side before PSZ presents an item as Steam-owned. A local PSZ cache is a projection for fast reads, not independent proof that Steam still grants ownership.

The current database trigger also rejects lifecycle-field updates to Steam-authoritative rows for every database role, not only the PSZ worker. If a future provider reconciler must update a Steam projection, a separately reviewed migration must introduce that narrowly scoped provider-authoritative transition path; provisioning another login role alone will not bypass the trigger.
- **Mobile-store purchases:** Apple/Google purchase tokens and transaction state must be verified with the relevant provider before any entitlement is granted. A client success callback is not sufficient.
- **Provider-neutral design:** provider identifiers and external instance identifiers must be namespaced. Never assume a Steam item instance ID is globally unique across providers.

A single item must not be independently minted in both PSZ and Steam merely because both systems display the same catalog definition. The implementation must explicitly define which provider owns issuance and how revocation, refunds, market sales, and reconciliation affect the PSZ projection.

## 4. Proposed owned-instance model

The eventual schema should represent at least:

- immutable internal `item_instance_id` (UUID or equivalent);
- `account_id` owner;
- `cosmetic_id` definition reference;
- acquisition source and provider namespace;
- optional provider item-definition and provider-instance identifiers;
- lifecycle state;
- created/updated timestamps and version for concurrency control;
- optional lock reason/reference for an in-flight operation;
- idempotency key or source-event identity for grant deduplication.

The schema must enforce provider-scoped uniqueness for external item identifiers and prevent an item instance from having two owners at once. Do not store payment credentials, raw provider tokens, or client-provided asset URLs in inventory rows.

Migration 047 implements a first constrained subset: canonical account and cosmetic foreign keys, PSZ-vs-Steam ownership authority, Steam instance uniqueness, stable grant idempotency key, version/state fields, and inventory event history with owner binding and transition-shape checks. This is not yet the complete provider model; retention, partitioning, transfer, and mobile-store purchase evidence remain out of scope.

## 5. Lifecycle and state transitions

Use explicit, validated transitions rather than allowing arbitrary client updates.

| State | Meaning | Allowed next transitions |
|---|---|---|
| `available` | Owned and usable | `locked`, `consumed`, `revoked` |
| `locked` | Temporarily unavailable during a trusted operation | `available`, `consumed`, `revoked` |
| `consumed` | Permanently consumed by a successful operation | terminal |
| `revoked` | Ownership entitlement withdrawn by an authorized source | terminal unless a separately audited restoration policy is approved |

Listing/trading should not be implemented as a cosmetic state toggle. A future marketplace operation needs a separate durable operation record and provider reconciliation; the instance must be locked against concurrent equip, consume, transfer, or listing actions while that operation is unresolved.

## 6. Idempotent grant and revoke contract

Every trusted grant/revoke command must carry a stable operation or source-event identifier. Enforce uniqueness in the database, not only in application memory.

A grant transaction must:
1. authenticate the trusted caller and authorize the grant reason;
2. validate the canonical account and lock the active cosmetic definition for the duration of the grant transaction, so a concurrent deactivation cannot race past the check;
3. validate provider evidence where the source is external;
4. insert the ownership instance and its audit event atomically;
5. return the original result for an exact replay;
6. reject reuse of the same idempotency key with a different payload.

A revoke transaction must identify the exact item instance and source reason, serialize against concurrent operations, update the entitlement and append the audit event atomically. Repeated identical revocation requests must be safe; contradictory requests must fail closed. `PostgresPlayerInventoryStore.revoke` implements this for PSZ-owned items only, locks the item row, increments its version, and writes the revocation event in the same transaction. It is not exposed by the current worker: the grant-only runtime DB role has no item UPDATE privilege. A future administrative revoke service must receive a separate DB role and explicit gateway policy. Steam-authoritative instances are rejected.

Do not implement generic client-facing grant, revoke, transfer, or balance-adjustment endpoints.

## 7. Loadout boundary

Loadout is a separate relation/projection, not an ownership flag. An equip request must validate on the server:

- the item instance belongs to the authenticated canonical account;
- its definition is active and compatible with the requested slot and game mode;
- the instance is in an equip-eligible state;
- no conflicting lock, listing, transfer, or consume operation exists;
- the request is fresh and rate-limited.

Use database constraints/transactions to prevent incompatible duplicate slot assignments and races between equip and ownership changes. Unequipping or equipping a cosmetic must never change gameplay parameters.

## 8. Cases, keys, trading and payments are separate

- Cases/containers and keys are inventory/economy objects with their own definitions and instances; they are not cosmetic categories.
- Opening a case is a separate atomic operation that consumes the container/key and grants a server-selected reward exactly once.
- Purchases require provider receipt verification, a durable purchase-intent/transaction record, and refund/reconciliation handling.
- Trading and Steam Community Market listings require provider-specific eligibility and external operation reconciliation. The catalog's `steam_market_eligible` flag is only an internal allowlist hint; it does not enable trading.
- Rank, XP, battle-pass claims, achievements, and statistics must not be written through the inventory API. They are separate progression domains.

## 9. Security, concurrency and audit requirements

- Derive `account_id` from the authenticated PSZ session or trusted service context; never accept it as an authorization claim from the client.
- Apply least-privilege database roles. API reads may be broader than mutations; only the dedicated `psz_runtime_inventory_worker` should receive inventory write permissions. It has EXECUTE on the catalog activation-lock function, column-limited INSERT on grant-event rows, and column-limited SELECT only on idempotency key, canonical request payload, and result item ID, plus column-limited INSERT on operation ID, idempotency key, operation type, canonical request payload, result item ID, and actor/reason fields; it has no direct catalog, event-ledger, or owned-item read access and no SELECT/UPDATE privilege on owned-item projections. Current issuance is grant-only. A future revoke capability must use a separate role and explicitly authorized command path; it must not rewrite item ownership identity/provenance, update/delete/truncate either ledger, or delete owned items. This database role does not authenticate a caller.
- Use transactions, unique constraints, row locks or compare-and-swap version checks for conflicting operations. Inventory grants acquire shared row locks on both the active cosmetic definition and its active category through `psz_inventory_lock_active_cosmetic_definition`; category deactivation therefore blocks new grants without deleting existing owned instances. The worker receives function EXECUTE rather than UPDATE on the catalog tables.
- Persist actor/source, reason code, correlation ID, idempotency key, and before/after state in append-only audit history.
- Do not expose provider secrets, raw purchase tokens, or internal fraud signals in client errors.
- Reconciliation must be bounded, retryable, observable, and safe under duplicate or out-of-order provider events.

## 10. Implementation sequence and release gates

1. Review migration 047 against the account schema, migration runner, runtime roles, and account-deletion/retention matrix.
2. Complete PostgreSQL integration coverage for transactional grant/revoke behavior, event atomicity, and concurrent retries.
3. Add a narrowly scoped trusted grant/revoke command gateway; do not expose commerce endpoints yet. The store, runtime role, HMAC-authenticated principal authorization boundary, loopback-only HTTP worker, dedicated systemd unit, and CI role/HTTP tests now exist in repository code. Before enabling it, provision a dedicated database login as a member only of `psz_runtime_inventory_worker`, provision a unique HMAC secret through systemd credentials, and test the deployment on an isolated staging host. Keep the worker disabled until those operator-controlled steps are reviewed.
4. Add read-only inventory projection endpoints with account isolation tests.
5. Add loadout operations and race-condition tests.
6. Only then integrate Steam Inventory Service and mobile purchase verification, with provider sandbox tests and reconciliation.
7. Add cases, trading, and marketplace as independent later domains.

No production readiness, Steam Market eligibility, cross-platform purchase entitlement, or target-CCU claim follows from this specification.
