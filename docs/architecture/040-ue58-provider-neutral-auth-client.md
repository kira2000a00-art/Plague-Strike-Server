# UE 5.8 provider-neutral authentication client boundary

## Status

Reference C++ source has been added under `ue-client-reference/Source/PlagueStrikeZombie/`. It is not yet compiled by Unreal Build Tool. The connected GitHub account currently exposes no dedicated UE game-client repository, so these files are isolated as a transfer-ready reference package and are not mixed into the Node.js server source tree.

## Design

The common game layer speaks only the PSZ HTTP contract and provider-neutral result types. `FPSZAuthFlowCoordinator` sequences the login/link flows; native identity SDKs are behind `IPSZNativeIdentityProvider` and `IPSZSteamTicketProvider`; secure token persistence is behind `IPSZCredentialVault`.

| Layer | Responsibility | Platform-specific |
|---|---|---|
| `FPSZAuthApiClient` | HTTPS login, identity list, link and unlink HTTP calls | No |
| `IPSZNativeIdentityProvider` | Obtain Apple/Google ID token | Yes |
| `IPSZSteamTicketProvider` | Obtain Steam Web API session ticket through Steamworks | PC only |
| `IPSZCredentialVault` | Store/load/clear the local PSZ session token securely | Yes |
| Game UI / gameplay | Display signed-in state and call auth flow | No |

The common client uses Unreal's HTTP runtime module (`FHttpModule`, `IHttpRequest`) and JSON serialization. Epic's UE 5.8 API documents these exact HTTP interfaces: https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/HTTP?application_version=5.8 and https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/HTTP/IHttpRequest?application_version=5.8.

## Source package

- `ue-client-reference/Source/PlagueStrikeZombie/Public/PSZAuthApiClient.h` and `Private/PSZAuthApiClient.cpp` — HTTPS API calls.
- `Public/PSZAuthFlowCoordinator.h` and `Private/PSZAuthFlowCoordinator.cpp` — shared asynchronous login/link orchestration.
- `Public/PSZNativeIdentityProvider.h` — Apple/Google native identity bridge.
- `Public/PSZSteamTicketProvider.h` — PC Steamworks ticket bridge.
- `Public/PSZCredentialVault.h` — secure session-storage interface.
- `PSZAuthClient.Build.cs.example` — module dependency example.

## Backend endpoint contract

### PC Steam login

1. PC Steamworks adapter obtains a ticket through `ISteamUser::GetAuthTicketForWebApi` and waits for the ticket callback.
2. `POST /v1/auth/steam` with exactly `{ "platformProof": "<ticket>" }`.
3. On HTTP 200, parse the same PSZ session fields and persist the token through the secure vault.
4. The backend verifies the ticket with Valve; never accept a client-supplied SteamID as proof.

For Steam account linking, pass the `steamTicketIdentity` returned by the PSZ link challenge unchanged to `GetAuthTicketForWebApi`, then submit that ticket as `platformProof` to the link-completion endpoint.

### Mobile first login

1. `POST /v1/auth/{apple|google}/challenge` with `{}`.
2. Native provider SDK receives the nonce using provider-specific rules.
3. `POST /v1/auth/{apple|google}` with exactly `challengeId` and `idToken`.

**Apple account-deletion release gap:** this is the current API contract, not the complete iOS release contract. It does not accept Apple's single-use authorization code or exchange it at Apple's token endpoint, and the backend does not store an Apple refresh token. Before iOS release, extend the native Apple credential result and PSZ API client to send the authorization code, exchange it server-side, and store the returned refresh token securely for deletion-time revocation. Do not put the refresh token in UE or the account identity table. See [043 — account deletion release contract](043-cross-platform-account-deletion-release-contract.md).
4. On HTTP 200, response contains `accountId`, `isNewAccount`, `token`, `sessionId`, `expiresAt`.
5. Persist only `token` via the secure credential vault. Never persist it in SaveGame, config, ordinary files, analytics or logs.

Login endpoints must be called without `Origin`, `Cookie` or `Authorization` headers. The current server rejects ambient credentials on these public endpoints.

### Account linking

1. Load the current PSZ session token from the secure vault.
2. `POST /v1/account-links/challenges` with Bearer auth and `{"provider":"apple"}`, `google`, or `steam`.
3. Complete the provider proof using the returned provider-specific value.
4. `POST /v1/account-links/challenges/{challengeId}/complete` with Bearer auth and exactly `provider`, `challengeToken`, `platformProof`.
5. HTTP 200 + `{"status":"linked"}` means linked. HTTP 409 `IDENTITY_CONFLICT` means that provider identity belongs to another PSZ account; never merge automatically.

The reference HTTP client does not add browser `Origin` or `Cookie` headers. It adds Authorization only to authenticated account-link management requests.

### Linked identity listing and unlink

- `GET /v1/account-links` returns the current account's provider names and link timestamps. The client does not receive external provider subject identifiers.
- `POST /v1/account-links/unlink-challenges` starts a short-lived challenge for a selected provider.
- `POST /v1/account-links/unlink-challenges/{challengeId}/complete` submits the fresh provider proof and challenge token.
- The C++ reference exposes `ListLinkedIdentities`, `StartAccountUnlink`, `CompleteAccountUnlink`, `UnlinkMobileProvider` and `UnlinkSteam`.
- Apple/Google unlink repeats native provider authorization using the challenge's provider nonce. Steam unlink obtains a new Steam Web API ticket using the exact returned `steamTicketIdentity`.
- `LAST_SIGN_IN_IDENTITY` is a deliberate refusal, not a retryable success. The backend counts only currently configured sign-in providers; legacy EOS rows are not treated as a login fallback.
- After successful unlink, refresh the list with `GET /v1/account-links`. The current PSZ session remains active.

## Nonce contract

Do not unify the provider nonce logic:

- Apple first login: PSZ returns raw challenge nonce. The Apple adapter computes SHA-256 over UTF-8 bytes, encodes Base64URL without padding, and passes that digest to AuthenticationServices.
- Google first login: pass the raw PSZ challenge nonce to Credential Manager `setNonce()`.
- Apple linking and unlinking: PSZ returns `providerNonce` as the raw `challengeToken`. Pass that raw value unchanged to AuthenticationServices; AuthenticationServices hashes it before placing the nonce claim in the signed ID token. Keep the raw `challengeToken` for the PSZ completion body.
- Google linking and unlinking: PSZ returns `providerNonce` as SHA-256/Base64URL of the raw challenge token. Pass the returned digest unchanged to Credential Manager `setNonce()`.

Apple documents the AuthenticationServices authorization request and credential callback flow. Google documents `setNonce()` for server-side replay protection in Credential Manager. References:
- https://developer.apple.com/documentation/authenticationservices/asauthorizationappleidprovider
- https://developer.apple.com/documentation/authenticationservices/asauthorizationcontroller
- https://developer.android.com/identity/sign-in/credential-manager-siwg-implementation

## Session storage

`IPSZCredentialVault` intentionally has no insecure default implementation. `ClearLocalSession()` only clears this device's stored token; it does not revoke the server-side session. Required concrete implementations:

- iOS: Keychain through native Objective-C++ / platform bridge.
- Android: Keystore-backed protected storage through a native Java/Kotlin bridge.
- Windows: OS-protected credential storage appropriate to the final Steam client packaging.

Do not implement the vault using `USaveGame`, `GConfig`, plaintext files, or unencrypted preferences. The server session is a bearer credential: anyone who obtains it can act as that session until expiry/revocation.

## Module dependencies

The example Build.cs lists `Core`, `CoreUObject`, `Engine`, `HTTP`, `Json`, and `JsonUtilities`. The API client itself does not require Blueprint exposure and does not perform cryptographic ID-token verification. The server remains the only authority for signature, issuer, audience, expiry, subject and nonce verification.

## Not implemented yet

- Concrete iOS AuthenticationServices adapter and Keychain vault.
- Concrete Android Credential Manager adapter and Keystore-backed vault.
- Concrete PC Steamworks login adapter and Steam Web API ticket callback integration.
- `UGameInstanceSubsystem` / UI wrapper around the coordinator (the coordinator itself is present as a plain C++ reference class).
- Logout/revocation endpoint wiring and session refresh strategy.
- UE 5.8 compilation, packaging, Android/iOS signing, and physical-device tests.

These are deliberately separate next tasks. The native bridges require the actual UE project, bundle/package identifiers, SDK/toolchain versions, and platform build configuration. No credentials or platform-specific secrets belong in this repository.
