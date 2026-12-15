# Research 011 — Community Server Economy, Monetization and Cross-Platform Purchase Boundaries

**Project:** Plague-Strike Zombie (PSZ)  
**Date reviewed:** 15 December 2026  
**Status:** Research/design only; not an implementation or legal approval.

## 1. Scope and evidence boundary

This document evaluates whether PSZ should operate or facilitate a separate economy for independently hosted community servers. It distinguishes:

- PSZ-owned global commerce and canonical-account entitlements;
- community-server-local permissions and benefits;
- voluntary support/donations to an independent operator;
- payments for real-world services such as hosting;
- digital goods or functionality consumed inside PSZ on Steam/Windows, Android or iOS.

This is a platform-policy and architecture review, not legal advice. Public platform documentation does not establish blanket permission for every community operator to sell access, VIP status, queue priority, gameplay advantages or virtual items around a third-party game. No written Valve approval, store review decision, legal opinion, community payment flow or tax assessment was obtained. Do not infer approval from the existence of Steam dedicated-server APIs.

## 2. Verified platform rules

### 2.1 Steam / Windows PC

- Steamworks says in-game purchases for a Steam title must use the Steam Microtransaction API so customers purchase through Steam Wallet. Its documentation covers in-game items, currency and other digital goods.
- The developer's purchasing server must finalize transactions and control item granting. A client callback or screenshot is not proof of a completed purchase.
- Valve warns about fraud, chargebacks, item movement and economic damage. Its guidance recommends transaction reconciliation and delaying trade/gifting of newly purchased items for at least 72 hours; apply only if PSZ later implements trade/gifting.
- Steam's economy guidance recommends improving the product and other players' experience rather than monetizing frustration or creating purchases that make the experience worse for others.
- The Steam Subscriber Agreement restricts commercial exploitation and hosting/matchmaking uses except where permitted by the agreement, applicable subscription terms or prior written consent. It is not a blanket community-server monetization authorization. The exact permissions applicable to PSZ and each operator must be confirmed with Valve and relevant partner terms before enabling a paid community program.

### 2.2 Android / Google Play

- Google Play's Payments policy requires Play Billing for paid access to in-app digital features, services, content and goods, including game items, virtual currency and subscriptions, unless a documented policy/program exception applies.
- The policy generally prohibits steering users from a Play-distributed app to another payment method for those in-app digital purchases, subject to eligible programs and regional requirements.
- Purchased in-app virtual currency must only be used within the app/game title for which it was purchased.
- An external community-server payment page is not automatically an exemption for a digital benefit consumed in the Android PSZ client. Any proposed exception needs a specific current policy and regional eligibility review.

### 2.3 iOS / App Store

- App Review Guideline 3.1.1 requires In-App Purchase to unlock in-app digital features or functionality, including subscriptions, game levels, in-game currency and premium content, subject to stated regional entitlements and exceptions.
- Guideline 3.1.2 requires an auto-renewable subscription to provide ongoing value, last at least seven days and be available across the user's devices; benefits and pricing must be clearly described.
- Guideline 3.1.3(b) permits a multiplatform service to let users access content, subscriptions or features acquired on other platforms or a website, including consumables in multiplatform games, provided those items are also available as in-app purchases in the app. Other regional purchase-link rules and entitlements must be reviewed separately.
- A web purchase of a PSZ digital benefit later consumed in the iOS game is therefore not automatically outside IAP requirements.

## 3. Required separation of economies

PSZ should maintain three distinct domains:

1. **Global PSZ economy (developer-owned):** canonical-account currency, cosmetics, battle-pass entitlements and global items. Only PSZ-controlled commerce and entitlement services may issue, revoke or refund these assets. Community operators cannot mint, transfer or sell them.
2. **Community-server-local administration:** server-local roles, moderation actions and configuration. These are permissions, not global player assets. They remain scoped to one verified `community_server_id` and cannot affect official matchmaking, other community servers or global account access.
3. **Community operator's external business:** any hosting, sponsorship, donations or other real-world commercial activity is legally and contractually separate from the PSZ global economy. PSZ must not describe it as an approved in-game purchase channel without explicit review and authorization.

Do not create a shared wallet, cross-server currency, operator-controlled global item grants or a central marketplace for community-server perks in the initial release.

## 4. Initial-launch recommendation

**Recommendation: no integrated community-server economy or monetization system at initial launch.**

Until platform and legal review is complete:

- Do not provide an API for community owners to sell or grant PSZ global currency, skins, inventory items, battle-pass progress, XP, ranked access or official matchmaking privileges.
- Do not provide a PSZ payment checkout, community wallet, paid VIP entitlement, paid queue-priority entitlement, paid gameplay-stat advantage or community-server item marketplace.
- Do not let a community owner reverse a PSZ global sanction.
- Do not let community payments modify weapon damage, health, movement, infection abilities, round objectives, drop rates or other competitive gameplay parameters in official modes.
- Keep server-local moderation independent of payment. An operator's local kick, mute or ban applies only to that operator's verified server, consistent with the server-local authority model.
- Keep the community directory informational. A listing, server claim or owner role is not a payment entitlement and must not be sold as one.
- Do not place external donation/payment links in the Android or iOS client unless the exact storefront, region, entitlement and link policy has been reviewed and approved.

This recommendation does not declare that every independently operated community server is prohibited from any external business activity. It means PSZ will not build, endorse or integrate a paid in-game community economy until the applicable rights and platform rules are verified.

## 5. Future review gates

Any later proposal must pass all gates before implementation:

1. **Rights and platform permission:** written confirmation from Valve or qualified counsel on relevant Steamworks, game distribution, server hosting and commercial-use terms; review Apple and Google policies for every affected client platform and storefront region.
2. **Benefit classification:** classify each payment by what the player actually receives: real-world service, voluntary contribution with no digital consideration, server-local digital access, digital item, subscription or gameplay advantage. The operator's label is not decisive.
3. **Payment routing:** document the required payment rail, external-link entitlement/program, regional availability, receipts, refunds and cancellation handling for Steam, Google Play and Apple.
4. **Account and scope binding:** any permitted server-local entitlement must bind to one canonical PSZ account and one verified `community_server_id`. Never trust client-supplied owner, server or entitlement scope.
5. **Fair-play boundary:** prohibit paid combat advantages and any community entitlement that leaks into official modes or another community server. Disclose any permitted server-local access restrictions before joining or paying.
6. **Fraud and chargebacks:** provider-side transaction verification, idempotent processing, reconciliation, refunds/revocations and immutable audit. Client callbacks and screenshots are not payment proof.
7. **Operator accountability:** verified ownership, published terms, clear pricing, support contact, refund/cancellation policy, privacy notice and abuse-report route.
8. **Security:** test account takeover, server-claim replay, owner/staff privilege escalation, cross-server IDOR, fake payment callbacks, duplicate grants, refund races and compromised operator credentials.
9. **Tax and consumer law:** determine merchant of record, VAT/sales tax, consumer cancellation/refund rights, receipts and jurisdictional obligations before collecting money.
10. **Separate approval:** a future community monetization proposal requires an explicit product decision and separate implementation plan. This research document is not authorization to launch it.

## 6. Current implementation status

- Global PSZ commerce remains unimplemented in the backend; the existing commerce audit records missing payment, transaction, catalogue, inventory and entitlement runtime.
- Community owner claims, staff roles, panel and community-server control plane remain design-only; no community payment or local-entitlement service exists.
- Steam Microtransactions, Google Play Billing and Apple In-App Purchase have not been integrated or sandbox-tested.
- No community operator has been approved, onboarded or paid through PSZ.
- **Recommended initial-launch decision:** no integrated community-server monetization; keep community moderation and configuration server-local; keep all global purchases and entitlements under PSZ control.
- **Open decision:** whether to permit a narrowly defined external operator support/donation model after Valve terms and applicable law are reviewed. This document does not decide that question.

## 7. Official references

- Valve, Steamworks Microtransactions: https://partner.steamgames.com/doc/features/microtransactions
- Valve, Microtransactions Implementation Guide: https://partner.steamgames.com/doc/features/microtransactions/implementation
- Valve, Steam Inventory Service: https://partner.steamgames.com/doc/features/inventory
- Valve, Steam Subscriber Agreement, section G: https://store.steampowered.com/subscriber_agreement/
- Apple, App Review Guidelines, sections 3.1.1, 3.1.2 and 3.1.3: https://developer.apple.com/app-store/review/guidelines/
- Google Play, Payments policy: https://support.google.com/googleplay/android-developer/answer/9858738

## 8. Verification statement

The linked official public documentation was reviewed on 15 December 2026. No legal opinion, Valve partner approval, app-store review decision, payment integration, community checkout, entitlement service or live transaction test was performed. All regional rules and provider terms must be rechecked immediately before implementation and submission.
