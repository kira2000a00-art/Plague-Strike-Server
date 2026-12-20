# Native Mobile Authentication and Identity-Link Client Contract

Status: backend API contract and provider-specific protocol verified in CI; a transfer-ready UE 5.8 C++ reference package exists but is not compiled by Unreal Build Tool; native SDK integration and device testing are not yet performed.

## Purpose

Define the exact native-client sequence for iOS and Android to:

1. Sign in with Apple or Google and obtain one canonical Plague-Strike Zombie (PSZ) account.
2. Link Steam, Apple, or Google identities to that already-authenticated PSZ account without account merging by email.
3. Preserve the same PSZ session model across platforms.

This document describes the current backend endpoints. It does not assert that native UE SDK integrations already exist.

## First login: Apple or Google

### 1. Request a server challenge

Send an HTTPS request with an empty JSON object:

- `POST /v1/auth/apple/challenge`
- `POST /v1/auth/google/challenge`

Headers: `Content-Type: application/json`.

Native clients should not send browser cookies or an Authorization header to these public login endpoints. The response contains:

- `challengeId`: UUID identifying this attempt.
- `nonce`: 256-bit cryptographically random Base64URL nonce.
- `expiresAt`: server expiry (five minutes).

The challenge is provider-bound and stored in PostgreSQL. A challenge is single-use.

### 2. Start the provider SDK flow with the correct nonce semantics

Do not pass the same representation to both providers.

**iOS / Sign in with Apple**

- Keep the raw server `nonce` for this sign-in attempt.
- Compute SHA-256 over its UTF-8 bytes and encode the digest as unpadded Base64URL.
- Set that digest as `ASAuthorizationAppleIDRequest.nonce`.
- Obtain the Apple identity token from the successful AuthenticationServices credential.
- Submit that ID token to PSZ. The backend computes the same digest from its stored raw nonce before comparing the signed token claim.

Apple's AuthenticationServices flow expects the nonce hash in the request. See Apple's [Sign in with Apple authentication documentation](https://developer.apple.com/documentation/signinwithapple/authenticating-users-with-sign-in-with-apple) and [identity-token verification guidance](https://developer.apple.com/documentation/signinwithapple/verifying-a-user).

**Android / Google Credential Manager**

- Pass the raw server `nonce` directly to `setNonce()` on the Google ID-token request.
- Configure the request with the registered server/Web client ID expected by the backend.
- Obtain the Google ID token.
- Submit that ID token to PSZ. The backend requires the token nonce to equal the original raw server nonce.

See Google's [Credential Manager Sign in with Google implementation](https://developer.android.com/identity/sign-in/credential-manager-siwg-implementation) and [backend authentication guidance](https://developers.google.com/identity/sign-in/android/backend-auth).

### 3. Complete PSZ login

Send:

- Apple: `POST /v1/auth/apple`
- Google: `POST /v1/auth/google`

Body currently contains exactly `challengeId` and `idToken`. This is sufficient for current ID-token verification, but it does not exchange Apple's authorization code or retain an Apple refresh token. That gap is a release blocker for programmatic Sign in with Apple token revocation; see document 043.

Native requests without an Origin receive a PSZ session token in the JSON response. The backend verifies the provider signature, fixed issuer, configured audience, expiry, issued-at time, subject and challenge nonce before consuming the challenge and resolving/creating the canonical account.

A successful response includes `accountId`, `isNewAccount`, `token`, `sessionId` and `expiresAt`.

The session token is a PSZ credential. Store it only in the platform's protected credential storage (iOS Keychain / Android Keystore-backed storage through an appropriate native integration). Never log it, include it in analytics, crash reports, URLs or screenshots. Send it to authenticated PSZ endpoints only as `Authorization: Bearer <token>`.

A failed or timed-out completion may have consumed the challenge. Start a fresh provider flow and request a new challenge; do not blindly replay a previously submitted ID token.

## Apple token lifecycle — release work still required

The current Apple login endpoint verifies the ID token only. It does not accept or exchange the AuthenticationServices authorization code, and it does not store an Apple refresh token. Apple's current guidance says to securely send the identity token and authorization code to the server, validate the code at `POST https://appleid.apple.com/auth/token`, and securely store the returned refresh token. The code is single-use and valid for five minutes. Apple's token-revocation endpoint requires a valid refresh token or access token plus the server-generated client secret.

Before iOS release:

1. Extend the Apple login contract to accept the authorization code from the AuthenticationServices credential in addition to the ID token.
2. Verify the ID token and nonce, then exchange the authorization code server-side using the registered Apple client ID and a server-generated client-secret JWT.
3. Encrypt and store the returned refresh token in a dedicated server-side secret/token store. Never return it to UE, expose it in logs, or store it as plaintext in the account identity table.
4. During account deletion, revoke the Apple token before deleting the stored token; reconcile provider outages without falsely marking revocation complete.
5. If no valid Apple token is available, still complete account deletion and provide the user with Apple's documented manual-revocation fallback.
6. For a backend-managed Apple identity, plan/configure the Apple server-to-server notification endpoint where applicable; Apple recommends it for processing account changes, and specific registration requirements depend on the final App ID/Services ID and target regions. If configured, validate notification JWS signatures and handle `consent-revoked` and `account-deleted` events idempotently. On iOS, observe `credentialRevokedNotification` and query `getCredentialState(forUserID:)` so the native client returns to an unauthenticated state.

Official Apple references: [Token validation](https://developer.apple.com/documentation/SigninwithAppleRESTAPI/Generate-and-validate-tokens), [Token revocation](https://developer.apple.com/documentation/signinwithapplerestapi/revoke-tokens), [TN3194](https://developer.apple.com/documentation/technotes/tn3194-handling-account-deletions-and-revoking-tokens-for-sign-in-with-apple).

## Link Steam, Apple or Google to the signed-in PSZ account

The linking endpoints require an existing PSZ session. For native clients use the Bearer token returned by PSZ login and omit browser Origin/cookie credentials. The server obtains the account ID and session binding from the authenticated session; request JSON cannot select an account.

### 1. Start a link challenge

`POST /v1/account-links/challenges`

Headers:

- `Authorization: Bearer <PSZ session token>`
- `Content-Type: application/json`

Body:

```json
{ "provider": "steam" }
```

The provider can be `steam`, `apple` or `google`, but only if its verifier is configured. The response includes `challengeId`, `challengeToken`, `provider`, `expiresAt`, and a provider-specific field:

- Steam: `steamTicketIdentity`. Pass this exact identity to Steam `GetAuthTicketForWebApi`.
- Apple: the returned `providerNonce` is the raw `challengeToken`. Pass it as `ASAuthorizationAppleIDRequest.nonce`. AuthenticationServices hashes the supplied nonce; the signed ID token nonce claim must therefore equal SHA-256(Base64URL) of the raw challenge token. Keep the raw `challengeToken` for the PSZ completion request.
- Google: the returned `providerNonce` is SHA-256(Base64URL) of the raw `challengeToken`. Pass that returned digest directly to Credential Manager `setNonce()`; Google places the supplied nonce in the ID token verbatim.

### 2. Obtain proof from the selected provider

- Steam: retrieve a Web API authentication ticket using the exact `steamTicketIdentity`.
- Apple: complete AuthenticationServices using the returned raw `providerNonce`; the SDK hashes it before signing the ID token nonce claim. Retain the resulting signed ID token.
- Google: complete Credential Manager using the returned digest `providerNonce`; retain the resulting signed ID token.

### 3. Complete linking

`POST /v1/account-links/challenges/{challengeId}/complete`

Body contains exactly:

```json
{
  "provider": "steam",
  "challengeToken": "<challengeToken returned by PSZ>",
  "platformProof": "<provider ticket or signed ID token>"
}
```

Use the matching provider value for the challenge. On success the server atomically consumes the challenge and inserts the verified provider subject under the authenticated PSZ account. A provider identity already linked to another account returns `409 IDENTITY_CONFLICT`; do not offer an automatic email merge. Invalid or mismatched fresh proof returns `401 PLATFORM_PROOF_INVALID`; a verifier outage returns `503 PLATFORM_PROVIDER_UNAVAILABLE`. Expired, mismatched or replayed challenges fail.

### 4. Session and UI behavior

Linking an identity does not create a second PSZ account and does not silently change the current account. Keep the current PSZ session. If linking fails, show a clear retry or conflict state without exposing provider tokens or challenge secrets.

The API exposes the authenticated linked-identities list and proof-verified unlink endpoints described in section 11. Do not display provider subject identifiers.

## UE integration boundaries

The UE client should expose a provider-neutral PSZ auth interface to gameplay/UI, while platform-specific native code owns the provider SDK calls:

- Common UE layer: challenge HTTP requests, strict response parsing, PSZ session storage bridge, authenticated requests, error mapping and account-link UI state.
- iOS native bridge: AuthenticationServices and Keychain.
- Android native bridge: Credential Manager / Google Identity and protected token storage.
- PC: existing Steam authentication path and Steam ticket flow for linking.

Do not implement identity token signature verification in the client as a replacement for backend verification. Do not accept client-supplied account IDs, provider subjects, email addresses or local "verified" flags.

## Release gates

- Register and configure the actual Apple bundle/App ID and Google server/Web client ID values as exact backend audiences.
- Verify Apple Sign in capability, bundle identifier and entitlement configuration.
- Verify Google OAuth client configuration, package name and signing certificate fingerprints.
- Confirm the native SDK's actual ID-token nonce claim matches the documented provider-specific representation.
- Test first login, returning login, already-linked identity, cross-account identity conflict, expired challenge, replay, network interruption, logout and session revocation on real devices.
- Complete store-policy review, account-deletion UX and privacy disclosures before public release.

A successful backend CI run is not evidence that Apple/Google console setup, mobile SDK integration, store approval or device testing has occurred.


## 11. Linked identity management API

The authenticated account can retrieve its linked-provider list:

```http
GET /v1/account-links
Authorization: Bearer <psz-session-token>
```

Cookie-based browser sessions must use the configured allowed Origin and CSRF validation. Native Bearer sessions do not send browser cookies or ambient credentials.

Response:

```json
{
  "identities": [
    { "provider": "steam", "linkedAt": "2026-12-15T12:00:00.000Z" },
    { "provider": "apple", "linkedAt": "2026-12-15T12:05:00.000Z" }
  ]
}
```

The response intentionally omits provider subject identifiers (SteamID, Apple subject, Google subject). The account ID is always derived from the authenticated PSZ session. Responses are marked `Cache-Control: no-store`.

The current API runtime exposes Steam and, when configured, Apple/Google account-link operations. The database schema also retains the legacy `eos` provider value, so an existing EOS identity may appear in this list. No EOS verifier is currently wired into the API runtime; do not offer EOS link/unlink actions until a verified EOS adapter is implemented and enabled.

Unlinking uses a separate short-lived, one-use, provider-bound challenge and fresh proof from the provider being removed. The server serializes link/unlink mutations per PSZ account and writes an `unlinked` audit event in the same PostgreSQL transaction as the deletion. The last-identity guard counts only currently configured sign-in providers (Steam, Apple and Google); a legacy EOS identity row is not treated as a usable login or recovery method.

### Start an unlink challenge

`POST /v1/account-links/unlink-challenges`

Body:

```json
{ "provider": "apple" }
```

The response contains `challengeId`, `challengeToken`, `provider`, `expiresAt` and provider-specific proof context:
- Steam: pass `steamTicketIdentity` exactly to `GetAuthTicketForWebApi`.
- Apple: pass raw `providerNonce` (equal to `challengeToken`) to AuthenticationServices; the signed ID token nonce claim is its SHA-256 Base64URL digest.
- Google: pass the returned SHA-256 Base64URL `providerNonce` to Credential Manager `setNonce()`.

### Complete unlink

`POST /v1/account-links/unlink-challenges/{challengeId}/complete`

Body:

```json
{
  "provider": "apple",
  "challengeToken": "<challengeToken>",
  "platformProof": "<fresh provider ticket or signed ID token>"
}
```

Possible results:
- `200 { "status": "unlinked" }`: identity removed and audit event committed.
- `409 LAST_SIGN_IN_IDENTITY`: operation refused; identity remains linked.
- `404 IDENTITY_NOT_LINKED`: verified provider identity is not linked to this PSZ account.
- `409 CHALLENGE_INVALID_OR_EXPIRED`: challenge invalid, expired, mismatched or already consumed.
- `401 PLATFORM_PROOF_INVALID`: the fresh provider proof is invalid or does not match the challenge; restart provider authorization rather than retrying the same proof.
- `503 PLATFORM_PROVIDER_UNAVAILABLE`: the provider verifier could not complete verification; retry later with bounded backoff.

A challenge is consumed when the last-identity guard or identity-not-linked condition is reached. Start a new challenge for any later attempt. Never implement unlink as a direct DELETE by provider name. The PSZ session remains active after unlink; any future sign-in using that removed provider will no longer resolve to this account unless explicitly linked again.
