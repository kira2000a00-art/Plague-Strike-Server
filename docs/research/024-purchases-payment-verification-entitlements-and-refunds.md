# Research 024 — Purchases, Payment Verification, Entitlements, Refunds and Cross-Platform Commerce

**Project:** Plague-Strike Zombie (PSZ)  
**Repository:** \`kira2000a00-art/Plague-Strike-Server\`  
**Branch:** \`research/steamworks-backend-scope-audit\`  
**Status:** Research and architecture proposal; no commerce implementation  
**Engine constraint:** Unreal Engine 5.8 remains the pinned target. This document is backend/platform research and does not claim UE client or server builds have been tested.

## 1. Purpose and scope

This document proposes a secure commerce and entitlement architecture for Plague-Strike Zombie across the intended PC, Android and iOS releases.

It covers:

- platform-specific purchase initiation and server-side verification;
- a PSZ-owned product catalogue and entitlement ledger;
- delivery of permanent cosmetics, consumable currency/items and other digital benefits;
- duplicate/replayed transaction prevention and idempotent fulfillment;
- refunds, chargebacks, revocations and purchase reconciliation;
- account binding across platforms and recovery/deletion interactions;
- store-specific responsibilities and operational controls;
- staged rollout and acceptance tests.

It does **not** select final prices, monetization design, tax/legal treatment, payment provider contracts, store products, battle-pass rules or a third-party commerce vendor. It does not create a cash wallet or permit player-to-player trading. It does not implement subscriptions; subscription-specific design should be added only if PSZ later chooses recurring paid benefits.

### 1.1 Product assumptions and boundaries

The product direction currently targets Windows PC through Steam and mobile distribution through Google Play and Apple App Store. The desired player identity is one PSZ account across platforms, with Steam identity as the initial verified provider in the inspected backend. Cross-platform account continuity is a product goal, not proof that Steam authentication is available as a login method on Android or iOS.

A platform purchase is not itself a PSZ entitlement. The server must verify the platform transaction, map it to the correct canonical PSZ account, and create the corresponding entitlement exactly once.

### 1.2 Related research boundaries

- Research 017 owns player progression, statistics, match history and competitive records.
- Research 018 owns XP, levels, rewards and cosmetic unlocks. This document owns paid transaction provenance and entitlement grants/revocations; it should call progression/reward services through explicit contracts rather than duplicate their state.
- Research 019 owns friends/social graph and cross-platform invites.
- Research 020 owns notifications.
- Research 022 owns moderation and sanctions. A purchase or refund must never override a gameplay sanction.
- Research 023 owns account support, privacy requests and account deletion. This document defines the commerce records that deletion must classify, export where required, and retain only with an independently documented legal basis.
- Research 014 owns infrastructure economics and spend guardrails. Commerce abuse controls must be coordinated with that work.

## 2. Verified current repository state

The audit was performed against the current \`main\` source, not against uncommitted files or imagined future services.

### 2.1 Inspected backend surface

Files inspected:

- \`src/api-http-application.ts\`
- \`src/postgres-api-runtime.ts\`
- \`src/contracts.ts\`
- \`src/postgres-steam-account-store.ts\`
- \`src/steam-auth-service.ts\`
- \`src/steam-ticket-verifier.ts\`
- \`src/account-identity-linking.ts\`
- \`src/postgres-account-identity-link-store.ts\`
- \`src/session-service.ts\`
- \`migrations/001\` through \`014\`
- \`package.json\`, \`README.md\`, and the complete \`src/\` and \`migrations/\` directory listings.

Verified observations:

1. The HTTP application currently routes Steam authentication, session operations and account-link operations. It has no purchase, store-notification, catalogue, inventory, wallet, refund or entitlement routes.
2. The PostgreSQL runtime composes Steam ticket verification, Steam account storage, session services, account-linking and rate limiters. The account-link handler is configured with \`enabledProviders: ["steam"]\`; the runtime does not configure Google Play, Apple App Store, Steam MicroTxn or EOS Ecom purchase verification.
3. The package manifest contains TypeScript, PostgreSQL, JOSE and test/build tooling; no commerce SDK or store server library is present.
4. The current migration sequence ends at \`014_dedicated_server_registry.sql\`. The inspected migrations contain canonical accounts, platform identities, sessions, match allocation/admission and rate limits, but no commerce tables.
5. The inspected API contracts describe dedicated-server directory records, not products, orders, transactions, inventory or entitlements.
6. Steam authentication verifies a Steam login ticket and maps the Steam identity to a canonical PSZ account. This is authentication, not proof of a purchase and not a Steam Microtransaction transaction verifier.
7. The current backend repository README describes an initial backend foundation/server directory. It does not document a commerce subsystem.

**Current implementation status:** no in-game store, purchase initiation, transaction verification, product catalogue, currency wallet, inventory/entitlement ledger, refund processor or store notification receiver was found in the inspected source. No purchase has been tested against a live or sandbox store by this research.

## 3. Core commerce invariants

1. **Server-authoritative ownership.** Clients can request a purchase or submit a platform transaction proof. Clients cannot grant themselves an item, set a balance, change a transaction status or decide a refund outcome.
2. **Verify before grant.** A product benefit is granted only after the relevant store/provider confirms a valid, completed transaction and PSZ validates product mapping, account binding, environment and fraud controls.
3. **Exactly-once effect, at-least-once delivery.** Store callbacks, client retries and worker jobs may arrive more than once. PSZ must make fulfillment idempotent so the entitlement effect occurs once even if processing is retried.
4. **Separate transaction from entitlement.** A payment record is evidence of a commercial event; an entitlement is the current PSZ right to access a product or benefit. A refund/revocation changes entitlement state but must not erase the historical transaction.
5. **Immutable product meaning.** The server records the product/SKU and catalogue version/price metadata that applied at purchase time. A later catalogue edit must not silently change an old transaction's meaning.
6. **No client-supplied price.** Price, currency, product ID, quantity limits and eligibility come from trusted PSZ catalogue and store configuration, not client JSON.
7. **Account binding is explicit.** A verified store transaction must be associated with the canonical PSZ account that initiated the purchase. Ambiguous ownership must be held for review, not attached to whichever account first submits it.
8. **Provider environments are isolated.** Sandbox/test transactions never create production entitlements. Environment is part of the transaction uniqueness scope and validation.
9. **No false purchase success.** A UI must distinguish pending, verifying, fulfilled, rejected and refund/revocation states. A store overlay success callback is not sufficient to show the item is already delivered.
10. **No secret leakage.** Raw store tokens, signed transaction payloads and provider credentials must not appear in logs, analytics, support messages or client-visible error text.
11. **No cross-platform assumptions.** Ownership portability depends on the product type, store rules, app configuration, platform contracts and PSZ account binding. It must be explicitly decided per SKU.
12. **No pay-to-win by accident.** Product configuration must identify whether a benefit is cosmetic, convenience, consumable or gameplay-affecting and require product/design approval before publication.

## 4. Product and entitlement model

### 4.1 Product types

A future catalogue may distinguish:

| Type | Example | Entitlement behavior |
|---|---|---|
| Permanent cosmetic | Character skin, weapon appearance, Nemesis/Echidna cosmetic | Durable ownership flag; not consumed on equip |
| Consumable | Single-use visual/effect item or defined consumable currency pack | Grant units to a ledger; decrement through server-authorised use |
| Non-consumable unlock | Permanent feature or content pack | Durable access entitlement |
| Time-limited entitlement | Seasonal pass or timed access, if later approved | Validity interval and explicit expiry |
| Subscription | Recurring service benefit, if ever selected | Renewal/expiry state machine; out of current scope |
| Promotional grant | Event code or compensation | Non-payment grant with issuer, reason and campaign reference |
| Earned reward | XP/mission/season reward | Issued by progression/reward system, not falsely recorded as a purchase |

Do not collapse all product types into a single integer currency balance. Permanent ownership, consumable quantities and time-limited access have different invariants and refund behavior.

### 4.2 Catalogue

A server-owned catalogue should include:

- stable internal \`product_id\`;
- immutable or versioned \`sku\` per provider/environment;
- product type and fulfillment policy;
- localized display metadata key (not client-authoritative price);
- enabled/disabled sale state and availability window;
- allowed platform/store and platform product identifier;
- quantity and purchase limits;
- entitlement mapping and grant policy version;
- refund/revocation policy;
- age/region/market restrictions where applicable;
- catalogue version and publication audit.

Store prices may vary by region, tax treatment and store configuration. PSZ should not assume that a single hardcoded USD price is the amount charged on every platform. The platform's approved price display is authoritative for the customer checkout; the backend records the returned transaction amount/currency when the provider makes it available.

### 4.3 Entitlement ledger

Recommended conceptual entities:

- \`products\`: canonical product definitions and lifecycle state;
- \`product_skus\`: provider, environment, external SKU/product ID and catalogue version;
- \`purchase_orders\`: PSZ order ID, canonical account, product, quantity, expected provider, creation/expiry and order state;
- \`store_transactions\`: provider transaction identity, environment, external transaction/order IDs, account binding, verification state, amounts/currency where available, timestamps and provider response digest/reference;
- \`entitlement_grants\`: immutable grant event linked to verified transaction/order or non-payment issuer;
- \`entitlement_balances\` or derived projections: current owned/available quantity, updated atomically with ledger events;
- \`entitlement_events\`: append-only grant, consume, expire, revoke, restore and adjustment events;
- \`store_notifications\`: provider event identity, payload digest, received/processed timestamps and outcome;
- \`commerce_outbox\`: durable external acknowledgements, notification dispatch and reconciliation tasks;
- \`refund_cases\`: refund/chargeback/revocation state and linked original transaction;
- \`commerce_audit_events\`: staff/system actions, reason codes and correlation IDs.

These are proposed schema names, not existing tables. The ledger should be the source of truth; a balance or inventory projection is a rebuildable view/cache, not an independent authority.

### 4.4 Unique constraints and idempotency

Use provider-specific uniqueness constraints such as:

- unique(provider, environment, transaction_id);
- unique(provider, environment, purchase_token_hash) where the provider exposes a purchase token;
- unique(provider, environment, notification_id) where a stable event ID exists;
- unique(order_id, fulfillment_action) for a grant operation;
- unique(entitlement_source_type, entitlement_source_id, product_id, grant_sequence) for entitlement provenance.

Do not use a nullable or non-universal store order number as the only duplicate-prevention key. Google explicitly warns that not every purchase has an orderId and identifies purchaseToken as the unique transaction key. Store raw tokens only if strictly necessary, encrypted and access-controlled; a keyed digest can support lookup and uniqueness.

Every fulfillment operation should be transactional: validate verified transaction state, lock/claim the order, write transaction state, append grant event, update projection, and write outbox/audit rows atomically. A retry returns the prior result rather than issuing another grant.

## 5. Purchase flow — platform-neutral PSZ layer

A common high-level flow:

1. Player opens a store catalogue. Client receives a read-only, versioned catalogue from PSZ.
2. Client requests purchase initiation for an internal product ID and quantity.
3. PSZ authenticates the session, checks product availability and limits, derives the canonical account ID, selects the allowed platform SKU and creates a short-lived order.
4. Client launches the relevant platform purchase UI. The store handles payment credentials and user approval.
5. Client submits the provider's transaction proof/token or the provider sends a server-to-server notification.
6. PSZ validates the proof with the provider using server-held credentials and verifies environment, app/product IDs, purchase state, transaction uniqueness and account mapping.
7. PSZ atomically records the verified transaction and creates the entitlement grant.
8. PSZ performs required store acknowledgement/finalization/consumption only after the provider-specific conditions are met.
9. Client refreshes its authoritative inventory/entitlement view from PSZ.
10. Provider notifications and scheduled reconciliation update refunds, chargebacks and other later transaction changes.

### 5.1 Pending and uncertain outcomes

If the store reports pending, processing or an ambiguous network outcome:

- do not grant a permanent or consumable entitlement;
- preserve the order in a pending/verification state;
- allow safe status polling/retry;
- query the provider rather than trusting a stale client callback;
- avoid creating a second order solely because the first request timed out;
- return a stable PSZ order reference to the client.

If PSZ verifies a transaction but fails before grant commit, a retry must complete the same fulfillment exactly once. If PSZ commits the grant but fails before store acknowledgement, a retry must detect the existing grant and acknowledge without granting again.

## 6. Provider-specific integration boundaries

### 6.1 Steam on Windows PC

Steamworks Microtransactions is a provider-specific payment flow. The official implementation guide describes a purchasing server that initiates the transaction with Steam, receives the authorization result, calls FinalizeTxn only after successful authorization, and grants the item after successful finalization. Steam's overlay handles the customer's billing details in the in-game flow.

Relevant API operations include:

- \`ISteamMicroTxn/InitTxn\` to create a transaction;
- authorization result delivered to the game/client callback and forwarded to the purchasing server;
- \`ISteamMicroTxn/FinalizeTxn\` to capture/complete an authorized transaction;
- \`ISteamMicroTxn/QueryTxn\` to query an existing order;
- \`ISteamMicroTxn/GetReport\` to reconcile transaction/settlement/chargeback data.

Security requirements:

- Steam publisher Web API key stays on the server and is never shipped in the game client.
- Bind the order to the verified SteamID and canonical PSZ account before calling InitTxn.
- Client authorization callback is a signal to query/advance the transaction, not an independent proof of payment.
- Call FinalizeTxn only after the documented authorization success.
- Confirm final status with Steam before granting.
- Use the Steam Microtransaction Sandbox for test transactions; never mix sandbox and production IDs or keys.
- Implement reconciliation for transactions where callback delivery or server availability failed.
- Treat refunds/chargebacks as later financial events that may revoke or adjust the PSZ entitlement according to published policy and provider facts.

Important distinction: Steam login tickets authenticate a Steam user. They do not prove a Steam MicroTxn payment. The existing Steam auth verifier cannot be reused as a purchase verifier.

Steam inventory/Inventory Service is a separate platform capability with its own item-definition and item-grant model. Do not assume that using Steam MicroTxn requires using Steam Inventory Service, or that Steam inventory automatically provides a shared PSZ cross-platform inventory. The PSZ product direction must decide whether Steam is only the payment processor or also owns item delivery. For cross-platform cosmetics, a PSZ-owned entitlement ledger is the stronger canonical candidate, subject to Steamworks rules and commercial review.

### 6.2 Google Play on Android

Google Play Billing flow should send the purchase token to the secure PSZ backend. The backend should use the Google Play Developer API to verify the purchase and only grant after the purchase state is \`PURCHASED\`, not \`PENDING\`.

Important provider facts from Google's current documentation:

- \`purchaseToken\` is globally unique and suitable for duplicate detection; do not rely on \`orderId\` as the sole key because some purchases have no order ID.
- Verify the product/subscription using the corresponding Play Developer API endpoint.
- Bind the purchase to the expected PSZ account using an obfuscated account/profile identifier where configured, then verify that mapping on the backend.
- Acknowledge non-consumables and subscriptions; consume consumables after fulfillment, using the secure backend where possible.
- A purchase that is not acknowledged within three days may be automatically refunded and revoked. The backend should acknowledge promptly after successful grant.
- For rejected/fraudulent purchases, follow Google's documented refund/revoke process rather than leaving an ambiguous unacknowledged transaction to expire.
- Handle Real-time Developer Notifications (RTDN) as signals to re-query authoritative purchase state, not as an unverified direct grant.
- Support restore/reconciliation for purchases made while the client was offline or the app was reinstalled.

The three-day acknowledgement window is a provider rule cited from the current official documentation, not a PSZ-selected processing SLA.

### 6.3 Apple App Store on iOS

Use StoreKit and App Store Server APIs with signed transaction data:

- The client may send the signed transaction JWS to PSZ for server verification.
- PSZ validates the JWS signature and transaction claims using Apple's supported verification library/mechanism; decoding the payload without signature verification is not sufficient.
- Validate bundle/app identity, product ID, transaction ID, environment, ownership/account token where used, purchase/revocation status and transaction dates.
- Use App Store Server Notifications V2 for server-to-server transaction lifecycle events. Version 1 notifications are deprecated.
- Persist notification identity/digest and process idempotently. Respond successfully only after durable receipt/processing responsibility is secured; use the documented retry behavior on failure.
- Use App Store Server API transaction history/info to recover missed events and reconcile current transaction status.
- Treat refund/revocation events as entitlement state changes, not as deletion of the original transaction record.
- Configure sandbox and production notification endpoints/environments separately and test both.

Apple's signed JWS payload can be verified on the server. Merely Base64URL-decoding its payload does not establish authenticity.

### 6.4 EOS and Epic Games Store distinction

EOS Ecom documentation describes monetization and ownership verification for the **Epic Games Store**, including products, DLC, virtual goods and currency. It is not a generic in-app billing service that automatically handles Steam, Google Play or Apple App Store purchases.

The project has discussed EOS as a planned online-services candidate, but no EOS Ecom integration is present in the inspected runtime. Do not select EOS Ecom as a universal cross-platform commerce layer. Evaluate it only if Epic Games Store distribution or a specifically supported Ecom use case is added and the product configuration/contract permits it.

### 6.5 Cross-platform account mapping

A transaction must be linked to a PSZ account without relying on client-supplied arbitrary account IDs.

Recommended mapping:

- order is created while authenticated to canonical PSZ account A;
- the platform flow is bound to the relevant provider identity or provider account token;
- provider verifies transaction;
- backend checks that the verified provider identity matches the order's expected provider identity and account;
- transaction and entitlement are committed to account A.

If a player purchases while logged into an unlinked or different PSZ account, do not silently transfer the item. Route to a support/recovery flow under Research 023, with stronger verification and an auditable manual decision.

Account merge, account transfer and entitlement migration are separate privileged workflows; no purchase callback may perform them.

## 7. Refunds, chargebacks and entitlement revocation

### 7.1 Transaction and entitlement state are separate

A suggested transaction state model:

\`created → awaiting_authorization → authorized → finalized → verified\`

Exceptional states:

- \`pending\`
- \`declined\`
- \`cancelled\`
- \`verification_failed\`
- \`provider_unknown\`
- \`refunded\`
- \`partially_refunded\`
- \`charged_back\`
- \`revoked\`
- \`disputed\`

A separate entitlement state model:

- \`active\`
- \`partially_consumed\`
- \`consumed\`
- \`expired\`
- \`revoked\`
- \`suspended_review\`

Do not overload one \`status\` field to represent both payment and current access.

### 7.2 Refund/chargeback handling

When a store/provider reports refund, chargeback or revocation:

1. Authenticate the provider event or query the provider's authoritative API.
2. Deduplicate by provider event/transaction identity.
3. Load the original transaction and linked entitlement grant.
4. Determine whether the entitlement is permanent, consumable, already consumed, time-limited or shared across a bundle.
5. Apply the documented product policy. For permanent cosmetics, revoke access where appropriate; for already consumed currency/items, use a defined negative-balance, debt, restriction or manual-review policy rather than silently fabricating a refund.
6. Append a compensating entitlement event; never delete the original grant history.
7. Notify the player with a clear reason category and support route.
8. Record provider reference, event time, processing outcome and retry state.
9. Reconcile later provider status changes, including reversed chargebacks or corrected notifications.

Do not automatically ban a player solely because a refund occurred. Fraud sanctions belong to a separate evidence-based process under Research 022. A legitimate refund, family purchase, provider error or chargeback dispute is not by itself proof of cheating or malicious conduct.

### 7.3 Consumed currency and negative balances

If a refunded currency pack has already been spent, the game needs an explicit policy. Possible approaches include:

- allow a negative non-cash balance and block further paid/earned spending until resolved;
- revoke unspent units and mark spent units as a recoverable deficit;
- restrict future store purchases pending review;
- use a manual review for high-value or suspicious cases.

The correct policy depends on consumer law, store rules, product design and abuse patterns. Do not implement a hidden real-money debt, withdraw unrelated earned currency or confiscate unrelated permanent cosmetics without an approved policy.

### 7.4 Refunds and account deletion

Account deletion under Research 023 must not erase transaction evidence that must lawfully be retained. It should remove or anonymise personal/account linkage where required, while any narrowly retained financial record is isolated, access-restricted and subject to a documented legal basis and expiry. The commerce system must not use "fraud prevention" as a blanket reason to retain a complete profile.

## 8. Security and anti-abuse design

- Verify every transaction server-to-server with the provider's supported API or cryptographic signed payload.
- Never trust client-reported price, currency, purchase state, SKU, Steam authorization boolean or Apple JWS payload without verification.
- Store provider credentials in a secret manager/environment injection; rotate and restrict keys by app/environment.
- Bind order, provider identity, product, quantity, expected amount/currency where applicable, environment and expiry.
- Reject product IDs not present in the active server catalogue.
- Prevent replay with provider transaction uniqueness and atomic fulfillment.
- Rate-limit order creation, transaction submission, restore requests and status polling.
- Use idempotency keys for client initiation but do not let the client choose a provider transaction ID.
- Verify app/package/bundle ID and platform environment.
- Use signed webhook/JWS verification, strict TLS and bounded request bodies.
- Persist webhook receipt before acknowledging provider delivery, then process asynchronously with idempotency.
- Keep provider secrets and raw purchase tokens out of logs. Log keyed digests and opaque references instead.
- Monitor unusual purchase velocity, repeated token submissions, account/provider mismatch, refunds/chargebacks and entitlement consumption patterns.
- Use manual review thresholds for anomalies; avoid automatic permanent bans from a single noisy signal.
- Do not let game clients or dedicated servers call provider purchase APIs with publisher secrets.
- Dedicated servers should query PSZ authoritative entitlements or receive a signed/validated player entitlement snapshot; they must not independently accept client inventory claims.

## 9. API and job design proposal

No route or job below currently exists. These are candidates for a future implementation plan.

### 9.1 Player-facing API

| Candidate route | Purpose | Required controls |
|---|---|---|
| \`GET /v1/store/catalogue\` | Read active catalogue | public-safe metadata, cache/version |
| \`POST /v1/store/orders\` | Create purchase order | authenticated account, SKU allowlist, price from server |
| \`GET /v1/store/orders/{orderId}\` | Read own order status | account ownership, no provider secrets |
| \`POST /v1/store/transactions/steam/authorization\` | Submit Steam authorization signal | bound order, query Steam authoritative state |
| \`POST /v1/store/transactions/google-play\` | Submit Google purchase token | server verification, token uniqueness |
| \`POST /v1/store/transactions/apple\` | Submit Apple signed transaction | JWS verification, bundle/environment checks |
| \`GET /v1/player/entitlements\` | Read current ownership | authenticated canonical account, no client mutation |
| \`POST /v1/player/entitlements/restore\` | Reconcile purchases for caller | provider verification, rate limit, no blind grants |

The server should not expose a generic \`POST /v1/player/entitlements/grant\` to clients.

### 9.2 Provider notification endpoints

Candidate provider routes:

- \`POST /v1/store/webhooks/apple/app-store-server-notifications-v2\`
- \`POST /v1/store/webhooks/google-play/rtdn\`

Steam MicroTxn authorization is generally a client callback forwarded to the purchasing server, followed by server-side transaction status/finalization calls; do not assume it uses the same webhook protocol as Apple/Google.

Each provider receiver must verify authenticity, persist a deduplication record and enqueue processing. Provider callbacks must not directly mutate arbitrary inventory rows without passing the shared transaction/entitlement service.

### 9.3 Internal jobs

- \`commerce.verify_transaction\`
- \`commerce.finalize_steam_transaction\`
- \`commerce.acknowledge_google_purchase\`
- \`commerce.consume_google_purchase\`
- \`commerce.process_store_notification\`
- \`commerce.reconcile_provider_transactions\`
- \`commerce.apply_refund_or_revocation\`
- \`commerce.expire_entitlement\`
- \`commerce.rebuild_entitlement_projection\`
- \`commerce.audit_catalogue_change\`

Jobs require stable idempotency keys, bounded retries, dead-letter/manual-review paths and a durable outcome. External API calls should not run inside a long database transaction; use outbox/lease patterns and commit state transitions around them.

## 10. Operations, finance and observability

Commerce introduces operational and financial obligations that are not present in a simple server directory.

Track at minimum:

- purchase initiation count and provider outcome;
- authorization/finalization/verification latency;
- verified transaction-to-entitlement grant latency;
- pending/unknown transaction age;
- duplicate/replayed transaction rejection count;
- provider API error and rate-limit rates;
- notification delivery lag and retry count;
- refunds, chargebacks and revocation rates by provider/SKU;
- entitlement reconciliation mismatch count;
- unacknowledged Google purchase age;
- Steam authorized-but-not-finalized orders;
- provider settlement/report reconciliation differences;
- worker queue age, dead-letter count and manual review backlog.

Do not log full personal payment details or provider secrets. Finance reconciliation should use provider reports and transaction references, with access restricted from ordinary support agents.

For the user's infrastructure cost priority, avoid polling every transaction aggressively. Use provider notifications where available, bounded scheduled reconciliation and targeted status queries for uncertain orders. Estimate provider API and database load before enabling frequent global scans.

## 11. Acceptance and verification matrix

Before production rollout, automate at least these tests:

| Area | Required test |
|---|---|
| Catalogue | Client cannot alter SKU, price, currency, product type or entitlement mapping |
| Account binding | Transaction for account A cannot grant to account B |
| Provider identity | SteamID / Google account binding / Apple appAccountToken mismatch fails closed |
| Environment | Sandbox transaction never grants production entitlement |
| Verification | Invalid signature, unknown product, wrong app ID and revoked transaction are rejected |
| Google pending | PENDING purchase creates no entitlement |
| Google duplicate | Replayed purchaseToken grants exactly once |
| Google acknowledgement | Grant succeeds once; acknowledgement retry does not duplicate grant |
| Apple JWS | Invalid signature or wrong bundle/environment is rejected |
| Apple notifications | Duplicate and out-of-order V2 notifications are idempotent and reconciled |
| Steam flow | FinalizeTxn is not called before successful authorization |
| Steam status | Client callback alone cannot grant; server QueryTxn/finalization is required |
| Fulfillment | Crash before commit and crash after commit both recover without duplicate grant |
| Consumables | Concurrent consumption cannot produce a negative or duplicated balance unless policy explicitly permits it |
| Refund | Refund/revocation appends a compensating event and preserves transaction history |
| Chargeback reversal | Reversal restores entitlement only according to verified provider state |
| Product change | Catalogue update does not mutate historical order product/price snapshot |
| Restore | Reinstall/device change restores only verified purchases for the correct PSZ account |
| Webhook | Invalid signature, oversized body and replayed event are rejected or deduplicated |
| Abuse | Rate limits prevent purchase/restore flooding without blocking ordinary retries |
| Audit | Staff grants, catalogue edits and manual adjustments are attributable |
| Privacy | Export/deletion workflows classify transaction records and retained data correctly |
| Dedicated server | Client cannot spoof entitlements; server-side state is authoritative |

No test in this matrix is claimed to have been run by this research.

## 12. Rollout gates and unresolved decisions

### Gate A — product and policy decisions

Before coding, decide:

- whether PSZ will sell anything at launch or remain paid upfront only;
- which exact product types are allowed;
- whether any consumable currency exists;
- whether cosmetics are cross-platform entitlements or store-specific;
- whether a battle pass is a one-time non-consumable/time-limited product or subscription;
- how refunds of consumed currency/items are handled;
- whether player-to-player trading is permanently excluded;
- how store pricing, regional price display and tax records are handled;
- whether the game offers web purchases (not assumed here).

### Gate B — provider feasibility and contracts

- Confirm Steamworks Microtransactions eligibility, app configuration, publisher permissions and commercial requirements.
- Confirm Google Play Billing product setup, Developer API access, RTDN configuration and current policy.
- Confirm Apple Paid Applications agreement, in-app purchase configuration, App Store Server API credentials, notifications and current policy.
- Re-evaluate EOS Ecom only if Epic Games Store distribution is added; do not treat it as a universal mobile/Steam payment provider.
- Confirm legal entity, tax, consumer support, refund policy and data-processing obligations with qualified professionals.

### Gate C — technical implementation

- Build a canonical catalogue and immutable order snapshots.
- Implement provider adapters separately from the provider-neutral transaction/entitlement ledger.
- Implement transaction verification, uniqueness, atomic grant, outbox and reconciliation before UI polish.
- Implement refund/chargeback handling before selling consumables or permanent paid cosmetics.
- Test sandbox flows, provider outages, duplicate callbacks, account mismatch and restore behavior.
- Integrate authoritative entitlement checks with game backend and dedicated servers.
- Add operational dashboards, alerts, finance reconciliation and support runbooks.

### Open decisions

- Steam MicroTxn vs Steam Inventory Service vs PSZ-owned entitlement delivery.
- Whether the initial game price on Steam is the only monetization at release.
- Mobile store product parity and whether any platform-specific SKU differences are permitted.
- Whether cross-platform purchased cosmetics can be used on every platform under each store's rules.
- Currency model, if any; earn/spend rules and refund debt policy.
- Permanent vs time-limited nature of any battle pass.
- Manual compensation authority and dual-approval thresholds.
- Exact data retention for transaction evidence, refunds and accounting records.
- Whether to build a separate commerce service or keep the first implementation inside the existing backend runtime.
- Whether a dedicated inventory service is warranted at launch or a transactional entitlement ledger is sufficient.

## 13. Findings and recommendations

1. The current backend is not a commerce backend. It provides Steam authentication and canonical account foundations, but no purchase or entitlement functionality.
2. Keep a provider-neutral PSZ transaction/entitlement core and isolate Steam, Google Play and Apple adapters. This avoids making one store's transaction model the game's universal account/inventory model.
3. Use the provider's server-side verification and lifecycle mechanisms. Steam authorization/finalization, Google purchaseToken verification/acknowledgement, and Apple's signed JWS plus App Store Server Notifications V2 are different flows and must not be flattened into a generic client callback.
4. Make entitlement grants ledger-backed and idempotent. Never trust client balance or ownership claims.
5. Implement refunds and chargebacks before enabling paid consumables. Historical transaction records and entitlement effects must remain separately auditable.
6. Do not implement EOS Ecom as a universal provider; its official Ecom overview is scoped to Epic Games Store commerce.
7. Do not decide final monetization or cross-platform SKU parity in backend code. Resolve product, store-policy and legal questions first.

## 14. Implementation boundary

This research change is documentation only. It must not:

- add or alter runtime source files;
- add migrations, purchase routes, webhook handlers or workers;
- create Steam/Google/Apple/EOS credentials or store products;
- enable live purchases, refunds, wallet balances or inventory grants;
- change game prices, monetization or battle-pass decisions;
- claim a provider integration or transaction test is complete;
- change UE 5.8 or imply that PC/mobile builds were tested.

## 15. Sources

Official primary references consulted:

1. Valve, Steamworks Microtransactions Implementation Guide: https://partner.steamgames.com/doc/features/microtransactions/implementation
2. Valve, ISteamMicroTxn Web API: https://partner.steamgames.com/doc/webapi/ISteamMicroTxn
3. Google, Play Billing security and purchase verification: https://developer.android.com/google/play/billing/security
4. Google, one-time purchase lifecycle, acknowledge/consume and pending states: https://developer.android.com/google/play/billing/lifecycle/one-time
5. Google, Play Billing integration and acknowledgement: https://developer.android.com/google/play/billing/integrate
6. Apple, App Store Server API: https://developer.apple.com/documentation/appstoreserverapi
7. Apple, Get Transaction Info: https://developer.apple.com/documentation/appstoreserverapi/get-transaction-info
8. Apple, Receiving App Store Server Notifications: https://developer.apple.com/documentation/appstoreservernotifications/receiving-app-store-server-notifications
9. Apple, Responding to App Store Server Notifications: https://developer.apple.com/documentation/appstoreservernotifications/responding-to-app-store-server-notifications
10. Epic Online Services, Ecom Interface Overview: https://dev.epicgames.com/docs/epic-games-store/services/ecom/ecom-overview

### Source interpretation notes

- Provider APIs and policies can change. Re-check current documentation and commercial eligibility before implementation and store submission.
- A successful client-side purchase callback is not proof of a verified transaction or entitlement.
- Store-specific transaction verification does not automatically establish cross-platform portability of a product.
- EOS Ecom documentation concerns Epic Games Store. It should not be generalized to other storefronts.
- This document is a technical research proposal, not financial, tax or legal advice.

---

**Verification label:** source-inspected / research-only. No purchase, payment, entitlement, refund, inventory or provider integration was implemented or tested by this document.
