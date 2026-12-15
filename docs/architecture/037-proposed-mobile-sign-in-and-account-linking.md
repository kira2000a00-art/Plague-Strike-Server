# Proposed mobile sign-in strategy and canonical account linking

## Decision status

**Proposed architecture; product-owner approval is still required before implementing provider credentials or changing runtime behavior.**

This decision does not change the existing Steam-first PC authentication path and does not claim that mobile sign-in is implemented.

## Product objective

A player must have one canonical Plague-Strike Zombie (PSZ) account across Windows/Steam, Android, and iOS. Progression, inventory, statistics, sanctions, purchases/entitlements, and matchmaking identity belong to that PSZ account, not to a platform identity.

A SteamID, Apple subject, or Google subject is only a verified login identity linked to the canonical PSZ account. Never merge accounts automatically by matching email addresses.

## Recommended platform sign-in

| Platform | Recommended sign-in | Purpose |
|---|---|---|
| Windows PC distributed on Steam | Steamworks Web API session ticket, verified by PSZ backend | Primary PC sign-in |
| iOS | Sign in with Apple | Native iOS sign-in option with server-verifiable identity |
| Android | Sign in with Google using Credential Manager | Native Android sign-in option with server-verifiable identity |
| Any platform | Existing PSZ session | Session after successful provider authentication |

Steam remains the user's PC identity. On mobile, Apple/Google provide platform-native sign-in. The player links Steam to the same PSZ account through an explicit, authenticated linking flow. This preserves cross-platform progress without depending on the Steam mobile app being installed or on an undocumented Steamworks mobile ticket flow.

This is a recommendation, not a claim that Apple or Google sign-in is mandatory on every store platform. Apple Guideline 4.8 has exceptions and applies according to the actual account/login design; the final iOS implementation must be checked against the then-current guideline and App Review interpretation.

## Account-linking flows

### Existing Steam player adds mobile sign-in

1. Player signs in on PC using a Steam ticket.
2. PSZ resolves the verified SteamID to the canonical PSZ account.
3. Player opens account security/linking and starts a one-time link challenge.
4. Player completes Sign in with Apple or Sign in with Google on the mobile device or supported secure web handoff.
5. The backend verifies the provider proof and consumes the challenge bound to the original PSZ session.
6. The new provider subject is linked to the existing canonical PSZ account.
7. Next time, the player can sign in on mobile and receive the same PSZ account.

### Existing mobile player adds Steam

1. Player signs in on mobile using Apple or Google.
2. Player selects "Link Steam account".
3. The backend creates a short-lived challenge bound to the authenticated PSZ session.
4. The user completes Steam OpenID 2.0 through the official Steam Community endpoint in a browser/system authentication session.
5. The backend validates the OpenID response, including the provider endpoint, return URL, nonce/association requirements supported by the chosen OpenID library, and extracts the SteamID only from the validated Claimed ID.
6. The backend consumes the challenge and links the SteamID to the existing PSZ account.
7. On PC, Steam ticket authentication resolves to that same account.

Do not accept a SteamID, Apple subject, Google subject, email, or account ID supplied by the client as proof. Do not auto-link based on matching email addresses. If the identity is already linked to a different PSZ account, return an explicit conflict and require a deliberate recovery/support process; never merge silently.

## Backend contract and data model

Keep `accounts` as the canonical account table and `account_platform_identities` as the provider-identity mapping. Extend provider values only through a reviewed migration. The current migration constraint permits only `steam` and `eos`; the current runtime config enables only Steam account linking. This must be changed deliberately, with tests and rollback planning.

Target provider identifiers:

- `steam`: SteamID64 returned by successful Valve ticket verification or validated Steam OpenID response.
- `apple`: Apple `sub` claim from a server-verified identity token.
- `google`: Google `sub` claim from a server-verified ID token.

Use the stable provider subject as the identity key, not email. Store email only if a separate product requirement justifies it and the user has been informed. Apple private relay email addresses must be treated as valid email addresses, not as account keys.

Every provider verifier must validate issuer, audience/client ID, signature, expiry, and protocol-specific nonce/state. Apple validation must verify the JWS signature using Apple's published keys, `iss=https://appleid.apple.com`, the expected `aud`, `exp`, and the nonce. Google validation must verify signature, issuer, audience, expiry, and nonce according to Google's server-side ID-token verification guidance. Provider keys/certificates must be refreshed safely; credentials remain server-side.

After verification, the backend resolves or links the provider subject to a PSZ account and issues the existing PSZ session. Matchmaker, Dedicated Server admission, player data, and sanctions continue to use the canonical PSZ account ID only.

## Security requirements

- One-time random challenges with a short expiry; store only token hashes.
- Bind link challenges to the authenticated PSZ account and session binding.
- Consume challenges atomically; reject replay and expired challenges.
- Require CSRF protection for cookie-based browser flows and strict allowed redirect/callback URLs.
- Use state and nonce for browser/native authorization handoffs; use PKCE where required by the selected OAuth/OIDC flow.
- Rate-limit start and completion endpoints by trusted client metadata and account.
- Never log raw ID tokens, authorization codes, Steam tickets, session tokens, or provider secrets.
- Prevent provider identity reassignment and silent account merges.
- Provide unlinking only when the account retains at least one usable sign-in method; require recent reauthentication for sensitive changes.
- Account deletion must revoke sessions and handle linked-provider tokens/records and user data under the published retention policy.

## Store and platform-policy considerations

### Apple

Apple's current App Review Guideline 4.8 requires an equivalent privacy-preserving login option when an app uses a third-party/social login service for its primary account, subject to listed exceptions. Sign in with Apple is the recommended iOS provider in this design. The exact applicability of 4.8 depends on the final login UX and whether the app exclusively uses the developer's own account system; do not claim an exemption without reviewing the final implementation.

Apple's server documentation requires server-side verification of identity tokens, including signature, issuer, audience, expiry, and nonce. The authorization code is single-use and short-lived; the backend should validate it through Apple's token endpoint when using the authorization-code flow.

### Google Play

Google Sign-In is a supported Android identity option through Credential Manager, and Google documents sending the ID token to the relying-party server for validation. Google Play's User Data policy separately requires an in-app account-deletion path and an external web resource when the app enables account creation. The project already has an account-deletion site, but its final URL and in-app UX must be verified before store submission.

## Implementation sequence

1. **Provider contract and migration:** introduce typed provider identifiers and a reviewed database migration for `apple` and `google`; preserve existing Steam/EOS rows.
2. **Apple verifier:** implement JWKS retrieval/cache, JWT signature and claim validation, nonce handling, bounded network timeouts, safe errors, and tests.
3. **Google verifier:** implement Google's supported server-side ID-token validation, claim checks, nonce handling, bounded network timeouts, safe errors, and tests.
4. **Steam browser-link verifier:** implement and test Steam OpenID 2.0 callback validation as a separate linking proof. Do not replace the current Steamworks ticket login.
5. **Provider-specific auth handlers:** add explicit endpoints and rate limits; issue the existing PSZ session only after verification.
6. **Linking runtime:** extend the existing challenge service and store to the new providers; keep account ID/session binding server-derived.
7. **Account security UX:** show linked identities, allow safe linking/unlinking, explain conflicts, and provide account recovery.
8. **UE 5.8 clients:** integrate Steamworks on PC, Authentication Services on iOS, and Credential Manager on Android behind a common PSZ authentication interface.
9. **Device/store testing:** test fresh account, existing account, link, conflict, unlink, token expiry, revoked provider access, reinstall, device migration, and account deletion on physical devices and store review builds.

## Current repository gap

The existing backend currently has:

- Steam ticket verification and Steam-first account creation.
- PSZ sessions for native Bearer and browser HttpOnly-cookie clients.
- A session-bound identity-linking challenge implementation.
- A provider identity table whose current SQL constraint allows only `steam` and `eos`.
- Runtime account linking currently enabled for Steam only.

It does **not** yet have Apple or Google verifiers, mobile provider endpoints, Steam OpenID callback linking, native UE client integration, provider credentials, or physical-device tests.

## Official references

- Apple App Review Guidelines, 4.8 Login Services: https://developer.apple.com/app-store/review/guidelines/
- Apple Sign in with Apple REST API: https://developer.apple.com/documentation/signinwithapplerestapi
- Apple Verifying a user: https://developer.apple.com/documentation/signinwithapple/verifying-a-user
- Valve Steamworks User Authentication and Ownership (Steam OpenID 2.0): https://partner.steamgames.com/doc/features/auth
- Android Sign in with Google / Credential Manager: https://developer.android.com/identity/sign-in/credential-manager-siwg
- Google Play account deletion requirements: https://support.google.com/googleplay/android-developer/answer/13327111

## Verification labels

- Recommended provider strategy: documented proposal; not yet approved as a product decision.
- Steam PC authentication: backend implementation exists; no production deployment or UE client test claimed.
- Apple / Google authentication: not implemented.
- Steam OpenID account linking: not implemented.
- Canonical account linking for new mobile providers: not implemented.
- Cross-platform client integration: not implemented or device-tested.
- Store compliance: policy sources reviewed; no App Store or Google Play review outcome is claimed.
