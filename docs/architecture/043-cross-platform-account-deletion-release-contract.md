# Cross-platform account deletion release contract

Status: release requirement and proposed implementation contract. No account-deletion API, in-game deletion UI, Apple token-revocation integration, or automated deletion worker is implemented by this document.

## 1. Current state

- The public Account Deletion page provides an external contact/request path.
- The current backend has canonical PSZ accounts, platform identities, sessions, and identity linking/unlinking.
- There is no authenticated endpoint that initiates or executes deletion of a canonical PSZ account.
- There is no UE 5.8 account-deletion screen or client flow.
- There is no Apple Sign in with Apple token-revocation integration.
- The public web page is not a substitute for the required in-app entry point on mobile.

Do not describe account deletion as automated or fully implemented until the server workflow and client entry points have been built and tested.

## 2. Store-policy requirements to verify before submission

### Apple App Store

Apple App Review Guideline 5.1.1(v) requires apps that support account creation to let users initiate account deletion from within the app. The option must be easy to find. If the user must finish deletion on a website, the app must link directly to the page where deletion can be completed.

Apple's current FAQ is stricter than an email-only support flow: apps outside highly regulated industries should not require users to send an email, make a phone call, or use chat support to complete deletion. Therefore the current PSZ mailto-based page is not a sufficient iOS deletion flow. The iOS client needs an authenticated deletion flow or a direct web completion path that meets Apple's guidance.

For Sign in with Apple, securely retain the authorization credentials needed for future revocation and use Apple's server-side revocation endpoint as part of deletion. Apple's TN3194 says to securely send the identity token and authorization code to the app server, exchange the single-use authorization code at `/auth/token` (valid for five minutes), and securely store the returned refresh token. The `/auth/revoke` endpoint requires a valid refresh token or access token and a server-generated client-secret JWT. The current PSZ `/v1/auth/apple` contract accepts only `challengeId` and `idToken`; it does not exchange the authorization code or persist an Apple refresh token. This is a release blocker for programmatic revocation if Sign in with Apple is used. If no valid refresh token, access token or authorization code is available at deletion time, Apple still requires the account deletion request to be fulfilled and documents a manual-revocation fallback. Apple also provides server-to-server notifications for account changes, including `consent-revoked` and `account-deleted`. A backend-managed PSZ account system should plan to use this endpoint for account-state reconciliation; confirm whether it is mandatory for the final App ID/Services ID configuration and target regions. Apple has announced a specific registration requirement for developers based in the Republic of Korea who register or update Services IDs from 2026-01-01. If configured, validate notification JWS signatures and process events idempotently. Native iOS should also observe `credentialRevokedNotification` and check `getCredentialState(forUserID:)`.

Official sources:
- App Review Guideline 5.1.1(v): https://developer.apple.com/app-store/review/guidelines/
- Apple’s detailed 5.1.1(v) account-deletion FAQ: https://developer.apple.com/help/app-review/guideline-reference/5-1-1-account-deletion
- Apple Human Interface Guidelines — Managing accounts: https://developer.apple.com/design/human-interface-guidelines/managing-accounts
- Apple Technical Note TN3194 — Handling account deletions and revoking tokens for Sign in with Apple: https://developer.apple.com/documentation/technotes/tn3194-handling-account-deletions-and-revoking-tokens-for-sign-in-with-apple
- Apple server-to-server notifications: https://developer.apple.com/documentation/signinwithapple/processing-changes-for-sign-in-with-apple-accounts
- Apple regional Services ID notification requirement notice: https://developer.apple.com/news/?id=j9zukcr6

### Google Play

If the app enables account creation, Google Play requires both:
1. An in-app path to delete the app account and associated data.
2. An external web resource where users can request account and associated-data deletion.

Google's FAQ explicitly allows an in-app link to the external account-deletion web resource. It also lists a customer-service email or a form as acceptable ways for the external resource to let a user submit a deletion request. The resource must load, be relevant and prominent, identify the app/developer, and let the user initiate deletion without reinstalling the app. Google also requires deletion of associated user data, subject to legitimate retention exceptions that are disclosed. The current PSZ email-preparation page can serve as a proposed Google Play external request channel only after its public availability and request path are verified; it does not mean data are actually deleted.

Official sources:
- Understanding Google Play's app account deletion requirements: https://support.google.com/googleplay/android-developer/answer/13327111
- User Data policy: https://support.google.com/googleplay/android-developer/answer/10144311

These policies can change. Re-check the current wording and applicable store rules before each submission.

## 3. Required PSZ product behavior

### User entry points

- PC: account settings should expose a clear Delete Account action.
- iOS: account settings must expose an in-app action that initiates account deletion.
- Android: account settings must expose an in-app action. It may open the external Account Deletion resource, subject to current Google Play policy.
- The public Account Deletion page remains available for users who have uninstalled the game or cannot access the client.

### Identity and authorization

- Resolve the canonical account exclusively from the authenticated PSZ session; never accept a client-supplied account ID as authorization.
- Require recent re-authentication or an equivalent fresh proof before irreversible deletion.
- Explain that deleting the PSZ account affects linked Steam, Apple and Google sign-in identities.
- Do not request passwords, bearer tokens, provider ID tokens, Steam tickets or verification codes by email.
- If Sign in with Apple is linked, revoke the Apple authorization using the official Apple server-side revocation flow as part of the deletion process.

### Data and service handling

Before implementing the endpoint, define a data inventory and a deletion/retention matrix for:
- canonical account record and platform identity links;
- active sessions, refresh/session tokens and outstanding identity challenges;
- match allocations, reservations and player-related match records;
- moderation records, local/global sanctions and security/fraud evidence;
- community-operated Dedicated Server records, including server-local ban lists, player identifiers, reports and appeals held outside PSZ-controlled infrastructure;
- support requests and operational audit records;
- data held by any analytics, hosting or other processors.

Delete or de-identify data that must be removed. Retain only records with a documented legal, security, fraud-prevention or operational basis, for a defined period, and disclose those exceptions in the Privacy Policy. Where a processor holds account data, send and track the corresponding deletion request. Community-operated Dedicated Servers may hold separate local ban lists, player identifiers, reports or appeals outside PSZ-controlled infrastructure. Before launch, define the operators' roles, what records they may retain, how a deletion request is routed to them, and what PSZ can or cannot erase centrally; do not promise that deleting a PSZ account erases third-party server records automatically.

### Server workflow requirements

The future deletion workflow should be:
- authenticated and re-authenticated;
- idempotent and safe against duplicate submissions;
- asynchronous where external provider revocation or processor deletion is required;
- auditable without storing passwords, bearer tokens, provider tickets or raw ID tokens;
- explicit about request status, expected processing time and any legally permitted retention;
- able to revoke all PSZ sessions and prevent new sign-in while deletion is pending;
- protected against races with account linking, unlinking, match allocation and reservation creation.

Do not simply delete the account row while leaving platform identity links or active sessions behind. Use a transaction/outbox workflow with reconciliation for external provider and processor actions.

## 4. Release gates

The following are not implemented and must remain marked as outstanding until verified:

1. Final data inventory and retention matrix approved for all account-related tables and external processors; the Privacy Policy accurately discloses any stored provider refresh tokens, their purpose, protection, retention and deletion.
2. Authenticated backend deletion-request endpoint and durable deletion workflow.
3. Fresh-authentication / confirmation contract and replay protection.
4. Apple authorization-code exchange and encrypted refresh-token storage during login, followed by server-side token revocation during account deletion. Implement server-to-server account-change notifications where applicable and appropriate for the final App ID/Services ID and regional requirements; implement native credential-revocation handling.
5. UE 5.8 PC, iOS and Android account-settings entry points.
6. Public external request path tested from a signed-out browser and from an uninstalled-app scenario.
7. Tests for duplicate requests, provider outage, partial processor failure, retries, account-linking races, session revocation and retained records.
8. Google Play Data Safety deletion declarations and external deletion URL completed in Play Console.
9. Physical-device tests and current Apple/Google store-policy review.

The concrete PostgreSQL table inventory, foreign-key dependencies and current cleanup behavior are documented in [044 — PostgreSQL account-data inventory and deletion matrix](044-postgres-account-data-inventory-and-deletion-matrix.md). Retention decisions in that matrix remain unapproved until explicitly confirmed.

## 5. Important distinction

The existing website is an external request channel, not a complete deletion system. The existing identity-unlink endpoint removes one linked sign-in identity while protecting the last usable login; it does not delete the canonical PSZ account or all associated user data.
