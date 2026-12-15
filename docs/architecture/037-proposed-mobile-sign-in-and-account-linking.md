# Proposed mobile sign-in strategy and canonical account linking

## Decision status

**Proposed product architecture; product-owner approval is still required for the final sign-in UX and provider policy.** The backend Apple/Google OIDC login and account-link implementations now exist, but only activate when exact provider audiences are configured. This document does not claim production provider configuration, store approval, or native mobile client integration.

The existing Steam-first PC authentication path remains unchanged. Backend mobile login endpoints exist, but mobile sign-in is not yet a supported released-game feature.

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

Keep `accounts` as the canonical account table and `account_platform_identities` as the provider-identity mapping. Migration `018_mobile_identity_providers.sql` now permits `steam`, `eos`, `apple` and `google` identities. The current API runtime enables Steam unconditionally and Apple/Google only when their exact audience variables are configured. No EOS verifier is wired into this runtime.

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

## Implementation sequence and current status

1. **Provider contract and migration — implemented:** migration 018 adds Apple/Google identity providers while preserving Steam/EOS rows.
2. **Apple verifier — backend implemented:** fixed Apple JWKS verification, issuer/audience/time/subject/nonce checks and tests. Production App ID/audience configuration remains outstanding.
3. **Google verifier — backend implemented:** fixed Google JWKS verification, issuer/audience/time/subject/nonce checks and tests. Production OAuth client configuration remains outstanding.
4. **Steam browser-link verifier — not implemented:** current Steam link/unlink endpoints require a Steamworks Web API ticket. Steam OpenID 2.0 callback validation for mobile remains a separate research task.
5. **Provider-specific auth handlers — backend implemented:** Apple/Google challenge and first-login endpoints are conditionally exposed and use existing PSZ sessions and rate limits.
6. **Linking runtime — backend implemented:** Steam is always enabled; Apple/Google are enabled when configured. EOS has no verifier wired into the API runtime.
7. **Account security API — backend implemented:** authenticated linked-identity listing, fresh-proof unlink challenges, last-configured-login protection and audit events exist. Game UI and account recovery UX remain outstanding.
8. **UE 5.8 client — reference package exists:** provider-neutral HTTP and flow-coordinator C++ source includes login, linking, listing and unlink. It is not compiled by Unreal Build Tool; native SDK bridges and secure vault implementations remain outstanding.
9. **Device/store testing — not performed:** test fresh and returning login, link, conflict, unlink, token expiry/revocation, reinstall, device migration and account deletion on physical devices and store review builds.

## Current repository gap

The existing backend currently has:

- Steam ticket verification and Steam-first account creation.
- Apple/Google ID-token verification and first-login account resolution, conditionally enabled by exact audience configuration.
- PSZ sessions for native Bearer and browser HttpOnly-cookie clients.
- Session-bound Steam/Apple/Google account linking, authenticated linked-identity listing and fresh-proof unlink.
- A provider identity table that preserves Steam/EOS identities and supports Apple/Google identities.
- A last-login guard that counts only currently configured sign-in providers; legacy EOS identity rows are not treated as a login fallback.
- UE 5.8 C++ reference source for login, linking, listing and unlink, not compiled by Unreal Build Tool.

It does **not** yet have production Apple/Google provider registration and credentials, Steam OpenID callback linking for mobile, native UE SDK adapters, secure platform vault implementations, an integrated game UI, or physical-device/store tests. EOS is not wired as a verifier in the current API runtime.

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
- Apple / Google backend authentication and account linking: implemented, conditional on configured audiences; no production provider setup claimed.
- Steam OpenID account linking for mobile: not implemented.
- Linked-identity listing and fresh-proof unlink API: implemented; no in-game UI integration claimed.
- UE 5.8 C++ reference client: committed but not compiled; native SDK and secure vault adapters not implemented.
- Cross-platform client integration: not device-tested or store-reviewed.
- Store compliance: policy sources reviewed; no App Store or Google Play review outcome is claimed.
