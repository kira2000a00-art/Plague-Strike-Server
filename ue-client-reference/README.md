# Plague-Strike Zombie UE 5.8 authentication client reference

This directory is a **client-source reference package**, kept here temporarily because the connected GitHub account currently exposes only the server, privacy-policy, and account-deletion repositories. It is not part of the Node.js backend build or runtime.

## Intended destination

Copy these files into the future Unreal Engine 5.8 project module:

`Source/PlagueStrikeZombie/Public/`
`Source/PlagueStrikeZombie/Private/`

The module name follows the project's technical passport: `PlagueStrikeZombie`.

## Included

- `PSZAuthApiClient.h/.cpp`: provider-neutral HTTPS JSON client for PC Steam login, Apple/Google mobile login, linked-identity listing, identity linking and proof-verified unlink endpoints.
- `PSZAuthFlowCoordinator.h/.cpp`: shared async flow coordinator for login, linking, linked-identity listing, fresh-proof unlinking and local session clearing.
- `PSZNativeIdentityProvider.h`: native provider bridge contract for Apple AuthenticationServices and Google Credential Manager.
- `PSZSteamTicketProvider.h`: PC-only Steamworks Web API ticket bridge.
- `PSZCredentialVault.h`: secure-session-storage contract. No insecure file/SaveGame implementation is provided.
- `PSZAuthClient.Build.cs.example`: required Unreal module dependencies.

## Security boundaries

- The backend alone verifies Apple/Google ID-token signatures and provider claims.
- Login challenge and completion requests must not send cookies, Origin, or Authorization headers.
- Account-link list, link and unlink requests require the current PSZ Bearer session.
- Unlink always obtains a new provider proof bound to the unlink challenge. A PSZ session alone is insufficient; the backend refuses to remove the final configured sign-in method.
- Session tokens must be stored only through a platform-secure vault implementation (iOS Keychain / Android Keystore-backed native storage). Never use SaveGame, config, plain files, logs, analytics, or crash metadata.
- Apple adapter behavior: hash the raw first-login challenge nonce with SHA-256 and Base64URL before setting the AuthenticationServices request nonce. For linking and unlinking, pass the raw `providerNonce` (equal to the challenge token) unchanged; AuthenticationServices hashes it for the signed ID-token nonce claim.
- Google adapter behavior: use the raw first-login challenge nonce with Credential Manager `setNonce()`. For linking and unlinking, pass the returned SHA-256/Base64URL `providerNonce` unchanged.
- The adapter returns only the provider ID token to the common layer. It must not claim the user is authenticated until PSZ backend completion succeeds.

## Verification status

**Not compiled against Unreal Engine 5.8 and not device-tested.** The actual UE project, Xcode/Android toolchains, Apple/Google app registrations, native SDK adapters, and secure-vault implementations are not available in the connected repositories. The source is a reviewed starting point, not a claim of a working mobile build.

The backend repository CI does not compile these files. A future UE build must validate exact API compatibility and platform packaging.
