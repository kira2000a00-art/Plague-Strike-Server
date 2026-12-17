# 066 — Cross-platform commerce and entitlement architecture

## Status

Architecture proposal only. This document does not implement purchase endpoints, provider receipt verification, wallet balances, inventory grants, or store integrations.

The backend currently has canonical PSZ accounts and verified identity-linking components for Steam, Apple, and Google. Apple/Google provider audiences are optional runtime configuration, and native Unreal/mobile SDK integration is not complete. The current PostgreSQL schema has no purchase ledger, entitlement ledger, wallet, or player inventory tables. See architecture document 044 for the current data inventory and its scope.

The payment-provider decision is intentionally open. Do not infer that all purchases must use Steam merely because Steam is the canonical PC distribution platform or that mobile purchases must use a particular store. The selected purchase channels must be confirmed before provider adapters and migrations are implemented.

## Product invariant

A player's progression and owned digital content belong to one canonical `accounts.account_id`, not to a SteamID, Apple subject, Google subject, device ID, or store receipt.

A platform identity proves who authenticated. A store transaction proves that a particular provider reports a purchase. These are different trust domains:

1. Authenticate the player and resolve the canonical PSZ account from the server-side session.
2. Verify the purchase with the transaction's authoritative store/provider adapter.
3. Resolve the provider transaction to a server-owned PSZ product catalog entry.
4. Atomically record the verified transaction and issue the corresponding entitlement/inventory ledger event.
5. Return the server-computed account inventory/entitlement state.

Never accept client-supplied account IDs, item IDs, prices, currency amounts, entitlement names, or a client assertion that a receipt is valid.

## Provider adapter boundary

Define a provider-neutral interface, with one adapter per approved purchase channel. Each adapter must verify against the provider's authoritative server API or signed transaction format, not trust a client-only success callback.

The normalized verified transaction should contain at least:

- provider and environment (production/sandbox/test);
- immutable provider transaction/order identifier;
- provider product identifier and transaction type;
- provider-reported purchase time and status;
- original transaction identifier where the provider supports renewals/restores;
- signed payload or receipt digest for audit correlation, not a raw bearer credential;
- verified account binding evidence and verification timestamp.

The adapter must fail closed on invalid signature, wrong application/package identity, wrong environment, revoked/refunded transaction, unknown product, malformed transaction, unavailable verification service, or ambiguous ownership. Temporary provider outages leave the request pending/retryable; they must not issue an entitlement.

Provider-specific fields must be retained where required to correctly process renewals, restores, refunds, revocations, and subscription lifecycle events. Do not force every store's transaction model into an oversimplified one-time receipt abstraction.

## Idempotency and economic integrity

The database design must enforce uniqueness for the provider transaction identity across the entire PSZ service, not merely per account. This prevents one valid transaction from being claimed by two PSZ accounts.

A retry of the same verified transaction by the same account and same product returns the existing result without granting a second item. The same provider transaction claimed by another account, mapped to a different product, or presented under an incompatible environment is rejected and recorded for investigation.

Persist the verified transaction, idempotency key, and entitlement ledger event in one PostgreSQL transaction. A lost HTTP response after commit must be recoverable by retrying the same provider transaction. The client must never be able to choose a new idempotency key to duplicate a provider transaction.

Use an append-only entitlement ledger for grant/revoke/adjustment events. A current inventory/entitlement projection may be maintained for reads, but it must be rebuildable from the ledger. Do not directly increment a client-visible wallet balance as the sole source of truth.

Refunds, chargebacks, subscription expiration, and provider revocation must produce explicit compensating events. Do not erase the original purchase event or silently rewrite history. The policy for already-consumed consumables and spent virtual currency must be defined before implementation; negative balances and debt/chargeback behavior must not be improvised.

## Product catalog and cross-store mapping

The server owns the canonical product catalog and maps each provider's product identifier to one canonical PSZ product. Store-specific identifiers may differ while granting the same canonical entitlement.

The catalog must define:
- product type (durable entitlement, consumable, subscription, battle-pass entitlement, or cosmetic);
- allowed provider/environment combinations;
- canonical grant payload and quantity;
- grant/revocation rules;
- subscription period and renewal semantics where applicable;
- whether a product is eligible for cross-platform use.

Do not trust price or product metadata sent by the client. Price display can be store-local, but the server determines the entitlement from the verified provider product ID and its approved catalog mapping.

## Notifications and reconciliation

Client purchase callbacks are not sufficient for lifecycle correctness. Where a provider offers signed server notifications, register an authenticated notification endpoint with signature verification, replay protection, and durable inbox processing.

The notification inbox must be idempotent and tolerate duplicate, delayed, and out-of-order events. Apply lifecycle transitions only after validating provider transaction lineage and current state. Run a periodic reconciliation worker for transactions that remain pending or whose notifications may have been missed. Keep provider notification handling separate from player-facing purchase requests.

## Security and operational requirements

- Require an authenticated PSZ session before attaching a purchase to an account.
- Bind a verified provider transaction to exactly one canonical account; never auto-merge accounts based on email.
- Use server-generated request IDs and database uniqueness constraints for every grant path.
- Verify application ID, bundle/package ID, environment, product ID, transaction status, signature and provider-specific claims.
- Never log raw receipts, signed transaction tokens, authorization codes, private keys, or store API credentials.
- Store provider secrets only in server-side secret management; do not commit them or expose them to UE clients.
- Rate-limit purchase verification and notification endpoints independently.
- Keep an auditable history of verification decisions, grants, revocations, refunds and administrative corrections.
- Provide a restricted, audited manual remediation path; never expose an admin endpoint that can arbitrarily mint currency or items.
- Test duplicate callbacks, simultaneous claims, lost COMMIT acknowledgements, refunds racing with grants, delayed notifications, account-link conflicts, and provider API timeouts.

## Implementation sequence after provider decision

1. Approve purchase channels for Windows/Steam, Android, and iOS, including whether mobile users may purchase in-app or only consume cross-platform entitlements.
2. Approve the canonical product catalog and refund/chargeback policy for consumables, cosmetics, subscriptions, and battle pass.
3. Implement provider-neutral transaction and entitlement stores, schema constraints, and ledger invariants.
4. Implement one provider adapter at a time using its current official server verification and notification contract.
5. Add signed notification inboxes and reconciliation workers for providers that support them.
6. Add authenticated purchase/restore endpoints and read-only inventory endpoints.
7. Add provider sandbox integration tests, then production-provider certification/configuration and operational monitoring.
8. Add Unreal Engine client flows only after the server contract and provider policies are stable.

## Explicitly not implemented

- No Steam purchase verification or Steam MicroTxn adapter.
- No Apple App Store Server API / signed transaction adapter.
- No Google Play Developer API / Real-time Developer Notifications adapter.
- No wallet, purchase, entitlement, inventory, subscription, or battle-pass persistence.
- No refund/chargeback processing.
- No provider notification inbox or reconciliation worker.
- No production store credentials, store app configuration, or end-to-end purchase tests.
