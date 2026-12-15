# UE 5.8 Cross-Platform PSZ Authentication Architecture

Status: earlier implementation blueprint. A transfer-ready UE 5.8 C++ reference package now exists under `ue-client-reference/Source/PlagueStrikeZombie/`; see `040-ue58-provider-neutral-auth-client.md`. That package is not compiled by Unreal Build Tool and does not establish native SDK or device-test completion.

## 1. Scope and fixed constraints

The client architecture must expose one provider-neutral PSZ account/session interface to game UI and gameplay code while delegating provider authentication to the platform that owns the credential flow.

- Engine baseline: Unreal Engine 5.8. Do not silently change the engine version.
- Common gameplay-facing layer: C++.
- PC identity provider: Steam ticket authentication.
- iOS identity provider: Sign in with Apple.
- Android identity provider: Google Credential Manager / Sign in with Google.
- Backend authority: PSZ API verifies provider ID tokens/tickets, maps provider subjects to one canonical PSZ account, and issues PSZ sessions.
- No account merge by matching email.
- Apple/Google login availability is conditional on product-policy approval and real provider app configuration. This document does not approve the final sign-in UX.
- No Apple/Google private credentials or provider client secrets belong in the UE client.

## 2. Module boundary

When the UE client repository is created, place the shared implementation in a runtime module named `PSZAuth` (proposed name; confirm against the eventual project module layout before creating files). Platform-specific implementations should be isolated behind platform interfaces and only compiled for their target.

Proposed source organization:

```text
Source/
  PlagueStrikeZombie/
    Public/
      Auth/PSZAuthSubsystem.h
      Auth/PSZAuthTypes.h
    Private/
      Auth/PSZAuthSubsystem.cpp
  PSZAuth/
    Public/
      PSZAuthProvider.h
      PSZAuthApiClient.h
      PSZAuthSessionStore.h
      PSZAuthPlatformBridge.h
    Private/
      PSZAuthProvider.cpp
      PSZAuthApiClient.cpp
      PSZAuthSessionStore.cpp
      PSZAuthPlatformBridge.cpp
      Platform/
        Windows/PSZSteamAuthBridge.*
        IOS/PSZAppleAuthBridge.*
        Android/PSZGoogleAuthBridge.*
```

This is a proposed layout, not a claim that these files currently exist.

## 3. Provider-neutral public contract

Game UI and gameplay code should depend only on a subsystem-level contract. They must not include Apple, Google, or Steam SDK headers.

Suggested operations:

- `GetAuthState()`
- `BeginSignIn(Provider)`
- `CompleteSignIn()` (internal callback path from the selected platform bridge)
- `BeginIdentityLink(Provider)`
- `CompleteIdentityLink()`
- `RefreshSession()` only if a refresh-token protocol is explicitly added by the backend; the current API contract does not define refresh tokens.
- `SignOut()`
- `GetCurrentAccount()`

Suggested states:

- `SignedOut`
- `RequestingChallenge`
- `AwaitingPlatformAuthorization`
- `SubmittingProof`
- `SignedIn`
- `LinkingIdentity`
- `RecoverableError`

All operations are asynchronous. UI receives typed results/events; it must not block the game thread while waiting for HTTP or native SDK callbacks.

## 4. Shared backend API client

The shared layer owns HTTPS requests and strict response parsing.

First login:

1. Request `POST /v1/auth/{apple|google}/challenge` with an empty JSON object.
2. Pass the server challenge nonce to the platform bridge using the provider-specific representation below.
3. Receive the signed provider ID token from the native bridge.
4. Submit exactly `challengeId` and `idToken` to `POST /v1/auth/{apple|google}`.

5. Validate the response shape and expiry; store the returned PSZ bearer credential only through the secure session-store abstraction.

**Apple release gate:** the current contract verifies only the ID token. It does not send/exchange Apple's authorization code or store an Apple refresh token. Before iOS release, add the authorization-code exchange and secure refresh-token storage needed for deletion-time token revocation; see [043 — account deletion release contract](043-cross-platform-account-deletion-release-contract.md).

Identity linking:

1. Send authenticated `POST /v1/account-links/challenges` with the selected provider.
2. Pass the returned provider-specific challenge field to the platform bridge.
3. Submit exactly `provider`, `challengeToken`, and `platformProof` to `POST /v1/account-links/challenges/{challengeId}/complete`.
4. Preserve the existing PSZ session. Linking must not silently switch accounts.

The backend is authoritative. The client must never decide or submit a provider subject, canonical account ID, email-based merge instruction, or a local "verified" flag.

## 5. Provider-specific bridge contract

### iOS — Apple

- Native bridge owns AuthenticationServices authorization and cancellation callbacks.
- For first login, backend returns a raw random nonce. Hash its UTF-8 bytes with SHA-256 and encode unpadded Base64URL before assigning the value to `ASAuthorizationAppleIDRequest.nonce`.
- For account linking and unlinking, backend returns `providerNonce` equal to the raw `challengeToken`. Pass that raw value as the Apple request nonce; AuthenticationServices hashes it. The signed ID token nonce claim is SHA-256(Base64URL) of the challenge token.
- Return the signed identity token to the shared layer; do not perform trust decisions in the native bridge.
- Store PSZ session credentials in Keychain through a narrow native storage adapter.

### Android — Google

- Native bridge owns Credential Manager / Google sign-in request and cancellation callbacks.
- For first login, pass the raw server nonce to the Google ID-token request's `setNonce()`.
- For account linking and unlinking, pass the returned digest `providerNonce` to `setNonce()`; the backend returns SHA-256(Base64URL) of the raw challenge token.
- Return the signed ID token to the shared layer.
- Store PSZ session credentials using Android protected storage, with Keystore-backed encryption where appropriate.

### Windows PC — Steam

- Keep Steam ticket acquisition isolated in the Steam bridge.
- For login, use the existing Steam authentication contract and exact ticket identity configured by the backend.
- For linking, use the exact challenge-specific `steamTicketIdentity` returned by the PSZ API with `GetAuthTicketForWebApi`.
- Never treat a client-reported SteamID as proof. The backend validates the ticket and resolves the provider subject.

## 6. Session security

- A PSZ bearer token is a secret credential. Never log it, place it in URLs, analytics, crash metadata, save games, or ordinary config files.
- Session persistence must use the platform secure-storage adapter. Do not silently fall back to plaintext disk storage if secure storage fails.
- Do not send browser cookies or ambient credentials from native login requests.
- Authenticated API calls use `Authorization: Bearer <token>`.
- Clear locally stored credentials on explicit sign-out and when the backend reports the session is revoked/invalid.
- Do not invent refresh-token behavior. Current login responses provide a PSZ session token, session ID, and expiry; refresh semantics require a separately designed backend endpoint.
- Redact authorization headers, provider ID tokens, Steam tickets, challenge tokens, and nonces from logs.

## 7. Error handling and retry policy

Map backend errors to stable client error codes rather than displaying raw server responses.

- `CHALLENGE_INVALID_OR_EXPIRED`: discard the attempt and request a new challenge.
- `PLATFORM_PROOF_INVALID`: provider proof invalid or mismatched; do not retry the same proof, restart provider authorization.
- `PLATFORM_PROVIDER_UNAVAILABLE` or `AUTHENTICATION_UNAVAILABLE`: offer retry with bounded backoff; never assume login succeeded.
- `IDENTITY_CONFLICT`: explain that this provider identity belongs to another PSZ account. Do not merge accounts or switch sessions automatically.
- Network timeout during completion: result may be ambiguous. Reconcile by starting a fresh login flow; do not blindly replay a consumed challenge.
- User cancellation: return to the signed-out/current-account UI state without treating cancellation as a server error.

## 8. Threading and lifecycle

- Native SDK callbacks may arrive outside the game thread. Marshal state changes and delegates back to the UE game thread before touching UObjects or UI.
- HTTP operations must be asynchronous and cancellable where the UE HTTP layer supports it.
- Guard callbacks with operation IDs/generation counters so stale callbacks cannot overwrite a newer login attempt.
- On application suspension/resume, do not assume a provider flow or HTTP request completed; resolve the current operation state and request a fresh challenge if necessary.
- Do not persist challenge IDs, nonces, provider tokens, or in-flight authorization state across process restarts.

## 9. Test plan before release

Automated client tests:

- State transitions and duplicate-click suppression.
- Malformed/missing API fields and unexpected HTTP status codes.
- Provider cancellation, provider SDK failure, and network timeout.
- Expired challenge and replay rejection.
- Session storage failure and sign-out cleanup.
- Identity conflict without account switching.
- Redaction tests for logs and crash diagnostics.

Platform/device tests:

- Windows Steam sign-in and Steam identity linking.
- iPhone Apple first login and account linking, including nonce-claim verification.
- Android Google first login and account linking, including nonce-claim verification.
- Returning login, app restart, logout, revoked session, offline mode, and provider outage.
- Verify package/bundle identifiers, signing certificates, entitlements, provider audiences and store-policy requirements.

Backend CI does not substitute for native SDK builds, platform signing, provider-console configuration, or real-device tests.

## 10. Work order once the UE client repository exists

1. Confirm the actual UE 5.8 project/module names and repository.
2. Implement shared types, state machine, and API client without provider SDK dependencies.
3. Implement secure session-store interfaces and platform-specific storage adapters.
4. Implement Windows Steam bridge and test against the existing Steam backend.
5. Implement iOS Apple bridge and validate the nonce behavior on a real device.
6. Implement Android Google bridge and validate the nonce behavior on a real device.
7. Implement account-link and unlink UI using the now-defined linked-identity listing and proof-verified unlink contract.
8. Run platform builds and security tests before marking any integration implemented.

Do not create speculative UE source files in this server-only repository. The actual UE client code belongs in the future game repository.
