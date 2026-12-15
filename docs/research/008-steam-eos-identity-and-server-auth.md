# 008 — Steam identity, EOS Connect and cross-platform account linking

Status: source/documentation research only. No UE project build, Steamworks runtime test, EOS login test, or Android/iOS device test has been performed.
Engine baseline: Unreal Engine 5.8. Do not change this baseline without an explicit project decision.

## Executive findings

1. Steam-to-EOS Connect is an officially supported path. Epic documents `EOS_ECT_STEAM_SESSION_TICKET` as supported by both `EOS_Auth_Login` and `EOS_Connect_Login`. The current documented ticket source is `ISteamUser::GetAuthTicketForWebApi`, with a non-empty identity string. The recommended default is `epiconlineservices`; the same value must be configured for the Steam identity provider in the EOS Developer Portal.
2. Do not reuse the EOS Steam ticket for our backend or another service. Epic explicitly says the identity string is security-relevant and tickets minted for the EOS-assigned identity must be used only with EOS SDK APIs. Obtain a separate ticket with a different identity for backend validation.
3. Steam's own server/backend authentication APIs are distinct. `GetAuthSessionTicket` + `BeginAuthSession`/`ISteamGameServer::BeginAuthSession` is the game-server session-ticket route. `GetAuthTicketForWebApi` + `ISteamUserAuth/AuthenticateUserTicket` is the backend route and requires a server-held Web API Publisher Key. The ticket APIs are not interchangeable.
4. An Epic account is not required for EOS Game Services. Epic's UE Online Subsystem documentation says that if Epic Account Services is not enabled but the Connect interface is enabled, external platform credentials are sent through `EOS_Connect_Login`. Epic's EOS overview says Multiplayer, Player and Game Data, and Trust and Safety do not require EOS Epic Account Services.
5. EOS Connect supports multiple external identity providers, including Steam, Apple, Google and Device ID. `EOS_Connect_LinkAccount` can link another external identity to an already logged-in Product User ID. Device ID is intended for mobile/PC seamless local login and can later be linked to a real account; however, a Device ID alone is device-local and is not a portable cross-device identity.
6. Steam browser login must not be confused with Steam game-session authentication. Steam OpenID 2.0 can prove a SteamID to a website and is a possible backend account-linking step on mobile, but it does not produce the Steam session ticket required by `EOS_ECT_STEAM_SESSION_TICKET`.
7. Epic's identity-provider documentation also says EOS Game Services support Steam OAuth through web-based login flows. However, Valve's public OAuth documentation describes a constrained partner integration requiring a Valve-issued Client ID and specific permissions; Valve says it will not provide a Client ID if the integration is not for cross-platform Cloud sync or Workshop support. Treat Steam OAuth as a promising but unconfirmed mobile route until Valve/Epic confirm the exact approved flow and use case.

## Official platform facts

### Steam ticket variants

| Purpose | Client API | Verifier | Important constraint |
|---|---|---|---|
| Steam client to game server | `GetAuthSessionTicket` | `BeginAuthSession` / `ISteamGameServer::BeginAuthSession`, then validate callback | Ticket is one-use; do not trust identity until validation callback succeeds. |
| Steam client to backend | `GetAuthTicketForWebApi(identity)` | `ISteamUserAuth/AuthenticateUserTicket` | Publisher Web API key stays on trusted backend; identity must match. |
| Steam browser sign-in/link | Steam OpenID 2.0 | Backend validates OpenID response and extracts SteamID64 | Browser identity proof only; not a game-session ticket and not app ownership by itself. |

Sources:
- Valve User Authentication and Ownership: https://partner.steamgames.com/doc/features/auth
- Valve ISteamUser API: https://partner.steamgames.com/doc/api/isteamuser
- Valve ISteamUserAuth API: https://partner.steamgames.com/doc/webapi/ISteamUserAuth
- Valve OAuth: https://partner.steamgames.com/doc/webapi_overview/oauth
- Epic EOS external credential enum: https://dev.epicgames.com/docs/api-ref/enums/eos-e-external-credential-type?lang=en-US
- Epic Identity Provider Management: https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/identity-provider-management?lang=en-US

### EOS Auth versus EOS Connect

- EOS Auth / Epic Account Services is not required merely to use EOS Multiplayer, Player/Game Data, or Trust and Safety.
- EOS Connect creates/authenticates EOS Product User IDs (PUIDs) using external identities. For this project, the desired default is Connect-only unless a specific EAS-only feature is later selected.
- Epic's UE OSS EOS documentation distinguishes `Use Epic Account for EOS login` from `Use EOS Connect APIs to create and link Product User IDs`. The first option introduces Epic-account login/linking; the second uses Connect game services.
- `EOS_Connect_Login` should be attempted first. For a previously unseen external identity, EOS returns an invalid-user/continuance response and the client follows the documented `EOS_Connect_CreateUser` flow. For adding another external identity to an already authenticated PUID, use the `EOS_Connect_LinkAccount` flow with the continuance token.
- Never silently create a second PUID if the player may already own progress under another identity. Ask the player to sign in using the account already associated with their progress or go through a deliberate account-link flow.

Sources:
- Epic EOS Get Started: https://dev.epicgames.com/docs/epic-online-services/accounts-and-social/eos-epic-account-services/getting-started
- Epic EOS Connect API: https://dev.epicgames.com/docs/api-ref/interfaces/connect
- Epic EOS Connect CreateUser: https://dev.epicgames.com/docs/api-ref/functions/eos-connect-create-user?lang=en-US
- Epic EOS Connect LinkAccount: https://dev.epicgames.com/docs/api-ref/functions/eos-connect-link-account?lang=ja
- Epic EOS Connect CreateDeviceId: https://dev.epicgames.com/docs/api-ref/functions/eos-connect-create-device-id?lang=en-US

## UE 5.8 integration candidates

### Candidate A — Engine-provided OnlineSubsystemEOS + EOS Plus + OnlineSubsystemSteam

Status: strongest first implementation candidate; exact UE 5.8 runtime behaviour still requires project build and integration tests.

Epic's UE 5.9 documentation describes EOS Plus as the bridge between EOS and a native platform subsystem such as Steam, and explicitly allows EOS Plus without Epic Account Services. It documents enabling Connect-based PUIDs, selecting `DefaultPlatformService=EOSPlus`, and `NativePlatformService=Steam`. UE 5.8 exposes the `OnlineSubsystemEOS` plugin/module in its API reference. The precise UE 5.8 EOS Plus UI/configuration and Steam ticket handoff must be checked against the installed UE 5.8 source/build before final implementation.

Potential advantages:
- Reuse Epic's maintained engine plugin and Valve's official Steamworks integration rather than adopting a third-party identity stack.
- Use native Steam identity on Windows while EOS Connect provides PUID-based game services.
- Keep Epic Account Services disabled if no EAS-only feature is required.

Risks/open checks:
- Confirm in UE 5.8 that the EOS Plus Steam token path requests the modern `WebApi` ticket with the exact identity `epiconlineservices`, not the legacy session ticket.
- Confirm SDK version is Steamworks SDK 1.57 or higher for `GetAuthTicketForWebApi`.
- Confirm dedicated-server EOS/Steam identity validation path and whether server process requires Steam client APIs, EOS server credentials, or both.
- Confirm Android/iOS do not load Steam OSS and instead use supported mobile credentials.

Sources:
- UE 5.8 OnlineSubsystemEOS API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineSubsystemEOS?application_version=5.8
- UE OnlineSubsystemEOS/EOS Plus overview and configuration (UE 5.9 docs; verify differences for 5.8): https://dev.epicgames.com/documentation/en-us/unreal-engine/online-subsystem-eos-plugin-in-unreal-engine
- EOS SDK/UE plugin overview: https://dev.epicgames.com/docs/epic-online-services/game-engines/game-engines-introduction

### Candidate B — UnrealExtendedFramework source

Repository: https://github.com/ElderDeveloper/UnrealExtendedFramework
Repository README states UE 5.8 as its target. Source inspected includes:
- `UnrealExtendedEOS/Source/UnrealExtendedEOS/Auth/EEOSAuthSubsystem.cpp`
- `UnrealExtendedSteam/Source/OnlineSubsystemExtendedSteam/Identity/OnlineIdentityExtendedSteam.cpp`
- `UnrealExtendedSteam/Source/OnlineSubsystemExtendedSteam/Auth/OnlineAuthExtendedSteam.cpp`
- `UnrealExtendedSteam/Source/UnrealExtendedSteam/User/ESteamUserSubsystem.cpp`
- `UnrealExtendedEOS/UnrealExtendedEOS.uplugin`

Observed implementation patterns:
- EOS module maps Steam credential type to `SteamSessionTicket` and supports a Connect-only auto-login route (without EOS Auth login).
- Steam module implements asynchronous `GetAuthTicketForWebApi` ticket retrieval and linked-account token handoff; it defaults the identity to `epiconlineservices` for the EOS path.
- The repository documents its Steam integration as desktop-focused (Win64/Linux/macOS), so that module is not a mobile Steam solution.

License audit:
- Repository root LICENSE is MIT for covered files.
- `UnrealExtendedSteam/LICENSE` is a separate proprietary license. It prohibits redistribution/sublicensing of the Steam module source except as expressly permitted by a separate agreement or authorized distribution channel. Do not copy or redistribute that module without a clear license grant.
- The EOS module appears covered by the root MIT license, but inspect all relevant files/dependencies and notices before copying any code. This repo is a source reference, not automatically approved production dependency.
- README notes third-party SDKs retain their own terms; Steamworks SDK must be obtained through an authorized Valve account.

Conclusion: useful UE 5.8 code reference for the exact Connect-only login and ticket-handoff pattern, but do not adopt the proprietary Steam plugin as an assumed free/open-source dependency. Prefer engine-provided Steam OSS + EOS Plus unless source audit or tests show a specific missing capability.

### Candidate C — EOS Integration Kit (Betide)

Repository: https://github.com/betidestudio/EOSIntegrationKit
- Repository metadata reports no SPDX license (`NOASSERTION`). Its `LICENSE` file says use is governed by the Unreal Engine EULA, while README text says MIT; this conflict must be resolved with the publisher before use.
- Plugin descriptor inspected declares `EngineVersion: 5.6`, not 5.8, although it lists Android and iOS platforms.
- Not selected as a ready-to-integrate UE 5.8 dependency until license discrepancy and UE 5.8 compatibility are resolved.

## Proposed Plague-Strike Zombie identity architecture (not implemented)

### Windows / Steam

1. Steam client starts and obtains a Steam Web API auth ticket using `GetAuthTicketForWebApi("epiconlineservices")` for EOS Connect.
2. EOS Connect authenticates the Steam external identity and returns the player's PUID. If first-time identity, follow the EOS CreateUser continuation flow.
3. Separately obtain a backend-specific Steam Web API ticket using a distinct service identity (for example, a project-controlled identity string; do not reuse `epiconlineservices`). Backend validates it with `ISteamUserAuth/AuthenticateUserTicket` and its server-only publisher key.
4. Backend maps the verified SteamID64 to the canonical PSZ account/PUID and issues its own short-lived session token.
5. Matchmaking backend creates a match-bound, player-bound, server-bound, expiring, single-use admission credential. Dedicated server validates that credential with the trusted backend before admitting the player.

### Android / iOS

Possible routes, in priority order:
1. EOS Connect login with Apple ID token on iOS and Google ID token on Android; link the resulting PUID to the same PSZ account through a deliberate account-link flow.
2. Evaluate EOS Game Services Steam OAuth via embedded/web login. Epic documents Steam OAuth as supported, but Valve's published OAuth setup requires a Valve-issued Client ID and constrained permissions. Do not assume this will be approved for general game-account sign-in.
3. Independently, Steam OpenID 2.0 can be used in a browser to prove SteamID64 to the PSZ backend and link that verified Steam identity to the already-authenticated mobile account. This is a backend account-link operation, not a Steam in-game ticket and not automatically an EOS Connect Steam link.
4. EOS Device ID can provide seamless first-run mobile access, but it is not sufficient as the only account recovery/cross-device identity. The player must link a portable provider such as Apple/Google or another approved identity.

### Canonical account rules

- Store stable internal `PSZAccountId` separately from SteamID64, EOS PUID, Apple subject, Google subject and device IDs.
- Enforce uniqueness for each provider identity; one provider identity cannot silently attach to two PSZ accounts.
- Require recent proof of control for both the currently logged-in account and the account being linked; use explicit confirmation and audit events.
- Never accept a client-supplied SteamID/PUID as proof of identity.
- Keep Steam publisher keys, EOS server credentials, signing keys and backend secrets off clients and out of public repositories.
- Treat EOS PUID and SteamID64 as identifiers, not bearer credentials.
- Do not rely on `HasAuthority()` or a client-side login result as the sole server admission check. Dedicated server admission is authorized by a short-lived backend-signed or backend-validated join credential bound to player, match, server and expiry.

## Open questions that block final implementation

1. Confirm whether the UE 5.8 EOS Plus Steam integration uses the modern WebApi ticket identity correctly and whether its code is compatible with the exact Steamworks SDK shipped/approved for the project.
2. Confirm the supported server-side EOS Connect validation model for a Linux dedicated server and whether Steam GameServer authentication is also required or redundant when EOS Connect plus backend join credentials are used.
3. Obtain written/current confirmation from Valve and Epic on using Steam OAuth as a mobile account-login/linking route for this game, including the required Client ID, scopes and approval.
4. Confirm Apple/Google EOS Connect provider setup and account-linking flow on both iOS and Android, including account recovery when a user changes device.
5. Confirm EOS Connect account-link conflicts and recovery procedures (already-linked Steam identity, two existing PUIDs, account merge policy).
6. Test all login/refresh/logout/revocation and duplicate-account cases in UE 5.8 Windows client + Linux dedicated server, then on physical Android/iOS devices.

## Current verification status

| Item | Status |
|---|---|
| Valve Steam ticket API semantics | Official documentation reviewed |
| Epic Steam credential type and EOS Connect support | Official documentation reviewed |
| EOS Connect-only mode without Epic player account | Official UE/EOS documentation reviewed |
| UE 5.8 OnlineSubsystemEOS module availability | UE 5.8 API reference found |
| UE 5.8 EOS Plus runtime ticket flow | Not yet verified by build/test |
| UnrealExtendedFramework source pattern | Source inspected; no build/test; Steam module proprietary |
| EOS Integration Kit | Descriptor and license discrepancy inspected; not selected |
| Android/iOS Steam OAuth route | Not confirmed with Valve/Epic |
| Dedicated-server production auth flow | Design proposal only; not implemented/tested |

## Key official references

- Valve Steam auth overview: https://partner.steamgames.com/doc/features/auth
- Valve Steam API: https://partner.steamgames.com/doc/api/isteamuser
- Valve Steam Web API auth: https://partner.steamgames.com/doc/webapi/ISteamUserAuth
- Valve OAuth: https://partner.steamgames.com/doc/webapi_overview/oauth
- Epic EOS identity providers: https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/identity-provider-management?lang=en-US
- Epic EOS external credential enum: https://dev.epicgames.com/docs/api-ref/enums/eos-e-external-credential-type?lang=en-US
- Epic EOS Connect CreateUser: https://dev.epicgames.com/docs/api-ref/functions/eos-connect-create-user?lang=en-US
- Epic EOS Connect LinkAccount: https://dev.epicgames.com/docs/api-ref/functions/eos-connect-link-account?lang=en-US
- Epic EOS Connect Device ID: https://dev.epicgames.com/docs/api-ref/functions/eos-connect-create-device-id?lang=en-US
- Epic UE OnlineSubsystem EOS/EOS Plus: https://dev.epicgames.com/documentation/en-us/unreal-engine/online-subsystem-eos-plugin-in-unreal-engine
- UE 5.8 OnlineSubsystemEOS API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineSubsystemEOS?application_version=5.8
