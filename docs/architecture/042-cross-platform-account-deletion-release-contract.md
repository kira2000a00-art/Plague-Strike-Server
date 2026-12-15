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

Apple App Review Guideline 5.1.1(v) states that apps supporting account creation must offer account deletion within the app. The option should be easy to find. Apple's guidance also states that an app using Sign in with Apple must use the Sign in with Apple REST API to revoke user tokens when deleting the account. Deactivation or temporary suspension alone is not account deletion.

Official sources:
- App Review Guidelines, section 5.1.1(v): https://developer.apple.com/app-store/review/guidelines/
- Apple Developer account-deletion guidance: https://developer.apple.com/news/?id=12m75xbj

### Google Play

If the app enables account creation, Google Play requires both:
1. An in-app path to delete the app account and associated data.
2. An external web resource where users can request account and associated-data deletion.

Google's FAQ says the in-app path may be a link that takes the user to the external account-deletion web resource; the user does not necessarily have to complete every deletion step solely inside the app. The external resource may use an appropriate support/request flow, but it must let the user initiate deletion and must be accessible without reinstalling the app. Google also requires deletion of associated user data, subject to legitimate retention exceptions that are disclosed.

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
- support requests and operational audit records;
- data held by any analytics, hosting or other processors.

Delete or de-identify data that must be removed. Retain only records with a documented legal, security, fraud-prevention or operational basis, for a defined period, and disclose those exceptions in the Privacy Policy. Where a processor holds account data, send and track the corresponding deletion request.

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

1. Final data inventory and retention matrix approved for all account-related tables and external processors.
2. Authenticated backend deletion-request endpoint and durable deletion workflow.
3. Fresh-authentication / confirmation contract and replay protection.
4. Apple token revocation for linked Sign in with Apple accounts.
5. UE 5.8 PC, iOS and Android account-settings entry points.
6. Public external request path tested from a signed-out browser and from an uninstalled-app scenario.
7. Tests for duplicate requests, provider outage, partial processor failure, retries, account-linking races, session revocation and retained records.
8. Google Play Data Safety deletion declarations and external deletion URL completed in Play Console.
9. Physical-device tests and current Apple/Google store-policy review.

## 5. Important distinction

The existing website is an external request channel, not a complete deletion system. The existing identity-unlink endpoint removes one linked sign-in identity while protecting the last usable login; it does not delete the canonical PSZ account or all associated user data.
