# Pre-release readiness gates

Status snapshot: 2026-12-15. This document separates repository implementation from production deployment and product/legal approval. A passing CI run does not mean a service is deployed or ready for public launch.

## Implemented in the server repository

- Steam ticket verification for the current trusted match-admission runtime.
- Optional Apple and Google first-login and account-link verification, enabled only when their expected token audiences are configured.
- Canonical PSZ account mapping for verified Steam, Apple and Google identities. No email-based account merging.
- Authenticated linked-identity listing.
- Provider-proof-based link and unlink challenges. Unlink is one-use, session-bound and provider-bound; account identity mutations are serialized in PostgreSQL; the final configured Steam/Apple/Google login identity cannot be removed; successful unlink writes an audit event in the same transaction.
- Invalid provider proof and provider-verifier outage have distinct API responses.
- Dedicated Server lifecycle control plane, durable provider-operation outbox, standalone worker process and Linux systemd templates.
- PostgreSQL maintenance CLI with bounded cleanup of expired service nonces, rate-limit buckets, Apple/Google first-login challenges, account link/unlink challenges and expired/revoked sessions.

The current server CI validates TypeScript, production build, unit/integration tests and PostgreSQL backup/restore. The latest verified server run at this snapshot passed 287 tests.

## Not deployed or not integrated

- No production PostgreSQL host, production secrets, Steamworks AppID/key, Apple client configuration or Google client configuration has been installed.
- Apple/Google runtime routes remain unavailable unless their expected audiences are configured. Native iOS/Android provider SDK adapters are not implemented in a built Unreal project.
- The Steam verifier is wired for the current admission path. An EOS admission verifier is not wired; Apple/Google account-login tokens are not Dedicated Server admission proofs.
- `ue-client-reference/` contains reference C++ source and interfaces only. It has not been compiled by Unreal Build Tool, integrated into the actual UE 5.8 game project or device-tested.
- No cloud provider has been selected. There is no production provider adapter, VM/container provisioning integration, production worker host or external scheduler. The systemd service and release scripts are templates, not a deployment.
- Dedicated Server control-plane and worker code must not be described as real cloud provisioning until a provider adapter is installed and exercised against a real provider account.

## Public legal pages and unpublished drafts

The `privacy-policy` repository publishes the pre-release Privacy Policy, Support and Terms of Service pages in six languages. The separate `delete-account` repository publishes the matching Account Deletion page in six languages. Both repositories share the same cross-page browser test suite.

- The Account Deletion page currently opens a prefilled support email. It is not an automated deletion workflow and does not itself revoke sessions or erase account data. This may be an external request path for Google Play if it meets Google's web-resource requirements, but it is not a sufficient iOS deletion flow: Apple's current guidance does not allow ordinary apps to require email support to complete deletion. See 043 for the verified platform distinction.
- The current Apple login endpoint accepts only an ID token; it does not exchange the authorization code or securely store a refresh token, so programmatic Apple token revocation is not yet possible. There is also no Apple server-to-server notification endpoint; confirm its applicability for the final App ID/Services ID and target regions. Native iOS credential-revocation handling (`credentialRevokedNotification` and `getCredentialState(forUserID:)`) remains a release requirement.
- EULA and Game Rules are working drafts in `privacy-policy/_drafts/`. GitHub Pages must not publish that directory; public pages must not link to these drafts until they are reviewed and explicitly approved.
- The legal drafts still require confirmation of the legally responsible operator, required business/contact details, governing law, local consumer provisions, platform/store terms, final enforcement process and effective dates.

## Data-retention and account-deletion gate

Current backend retention behavior must be reconciled with the final public Privacy Policy and Account Deletion process before production sign-in is enabled:

| Data | Current repository behavior | Release decision still required |
|---|---|---|
| Expired/revoked PSZ sessions and token-digest history | Eligible for cleanup 30 days after the latest of idle expiry, absolute expiry or revocation | Configure the external maintenance scheduler and confirm this period in the policy |
| Apple provider refresh/access credentials | Not stored by the current ID-token-only login flow; future authorization-code exchange must use encrypted server-side storage | Define key management, refresh validation, revocation, retention and deletion on unlink/account deletion before enabling Sign in with Apple. |
| Apple/Google first-login challenges | Five-minute challenge lifetime; stored nonce and challenge state eligible for cleanup 24 hours after expiry | Confirm the grace period and scheduler |
| Account-link and account-unlink challenges | Eligible for cleanup 24 hours after challenge expiry | Confirm the grace period and scheduler |
| Authentication/account-link rate-limit windows | Eligible for cleanup after 24 hours | Confirm operational retention |
| Successful identity link/unlink audit events | No automatic expiry or deletion task | Approve a retention period and lawful purpose before production |
| Canonical account and linked provider identities | No account-deletion endpoint or automated erasure workflow | Define deletion, unlinking, legal/security exceptions and transaction ordering |
| Gameplay, inventory, progression, moderation, anti-cheat and transaction data | Not yet represented by a complete live-game data model in this backend | Define data categories, retention and deletion behavior before those systems collect real player data |
| Community server-local bans, reports and appeals | Not stored in this backend; may be held by independently operated Dedicated Servers | Define operator roles, retention and deletion-request routing; central PSZ account deletion cannot automatically erase third-party server records. |
| Backups | Production backup system and retention are not configured here | Define backup retention and deletion propagation before launch |

The maintenance CLI does not schedule itself. A trusted external scheduler must be deployed and monitored. The CLI intentionally does not delete audit records without an approved retention policy.

## Product and platform decisions still open

1. Approve the final account sign-in policy for PC, iOS and Android; the Apple/Google arrangement remains a technical proposal until product and store requirements are confirmed.
2. Decide whether EOS is used only for planned online services or will also receive a separate account-identity/admission role. Do not treat EOS as implemented.
3. Select the cloud hosting provider and approve the cost model, regions, scaling policy and operational ownership.
4. Approve the final data-retention and account-deletion policy, then implement and test the actual deletion workflow.
5. Complete legal review and explicitly approve the EULA and Game Rules before moving them out of `_drafts`.
6. Build and test the UE 5.8 client integration on real Windows, Android and iOS targets.

## Source documents

- [036 — Cross-platform identity and mobile login](036-cross-platform-identity-and-mobile-login.md)
- [037 — Proposed mobile sign-in and account linking](037-proposed-mobile-sign-in-and-account-linking.md)
- [039 — Native mobile auth and identity-link client contract](039-native-mobile-auth-and-identity-link-client-contract.md)
- [040 — UE 5.8 provider-neutral auth client](040-ue58-provider-neutral-auth-client.md)
- [041 — UE cross-platform PSZ auth architecture](041-ue-cross-platform-psz-auth-architecture.md)
- [043 — Cross-platform account deletion release contract](043-cross-platform-account-deletion-release-contract.md)
- [044 — PostgreSQL account-data inventory and deletion matrix](044-postgres-account-data-inventory-and-deletion-matrix.md)

This snapshot is an engineering status document, not a legal opinion or a declaration of production readiness.
