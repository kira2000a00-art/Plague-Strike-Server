# 009 — Dedicated Server player admission and join-ticket security audit

Status: research/design only. No production authentication code has been added. No UE 5.8 build, Steam runtime test, EOS credential test, packet capture, replay test, or mobile device test has been performed.
Engine baseline: Unreal Engine 5.8. Do not change without explicit project decision.

## Executive decision

Use a provider-neutral Plague-Strike Zombie admission layer with separate platform verifiers. The dedicated server is the final admission authority; matchmaking/backend creates the reservation and authorizes the exact player-server pair.

Recommended first implementation shape:
- Windows/Steam: validate the Steam client ticket with the Steam Game Server auth API (or a vetted UE integration that does exactly this), then compare the validated Steam identity to the PSZ account binding and the backend-issued match reservation.
- Android/iOS: do not attempt Steamworks ticket validation on-device/server for a Steam identity that the mobile client cannot mint. Authenticate through the configured mobile provider and the PSZ backend, then present the same class of backend-issued PSZ admission credential.
- Common rule: the server admits only after both platform identity proof (where applicable) and backend authorization for this match/server. A SteamID, EOS PUID, player name, URL option, or client-supplied account ID is never proof by itself.
- EOS dedicated-server credentials are for server-to-EOS service access. They are not player credentials and must never be packaged into a public client.

## Officially documented mechanisms

### Steam game-server authentication

Valve documents the dedicated-server flow:
1. Client calls `ISteamUser::GetAuthSessionTicket` and sends the ticket to the server.
2. Server calls `ISteamGameServer::BeginAuthSession` (or the relevant Steam user auth interface for the chosen topology).
3. The immediate return only validates the ticket shape. The server must wait for `ValidateAuthTicketResponse_t` and accept only a successful result.
4. The server must end the auth session when the multiplayer session ends.
5. A session ticket is not the same as a `GetAuthTicketForWebApi` ticket. Valve explicitly says the Web API ticket cannot be used with `BeginAuthSession`, and vice versa.

Official sources:
- https://partner.steamgames.com/doc/features/auth
- https://partner.steamgames.com/doc/api/isteamuser
- https://partner.steamgames.com/doc/api/isteamgameserver

### EOS dedicated-server credentials

- EOS Developer Portal treats trusted servers as a distinct client type/policy.
- Epic explicitly warns never to use a trusted-server Client ID/Client Secret in a public game build.
- Trusted server clients can be configured with an IP allow list. Restrict policies to only the EOS features actually used.
- Epic staff stated that a dedicated server does not need Connect player/device authentication merely to use EOS Game Services; a trusted-server credential is sufficient to initialize the EOS Platform instance and use supported APIs.
- Do not reuse a player client credential as a server credential, and do not give a trusted-server credential to clients.

Sources:
- https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/client-and-client-policy/client-policy-guide
- https://dev.epicgames.com/docs/dev-portal/dev-portal-intro
- https://forums.unrealengine.com/t/viability-of-eos-for-hosting-dedicated-servers-and-multiple-instances-on-the-same-machine/2858387
- https://dev.epicgames.com/community/learning/courses/1px/unreal-engine-the-eos-online-subsystem-oss-plugin/eK7q/unreal-engine-epic-online-services-setting-up-a-dedicated-server-to-host-eos-sessions

### Unreal Engine packet security

- UE 5.8 exposes PacketHandler components and an EncryptionComponent hook.
- The UE networking console reference documents `net.AllowEncryption=2` as requiring encryption on the server, rather than merely allowing it.
- Epic's Lyra release notes document a packet-encryption sample added in UE 5.2; this is a reference pattern, not proof that the PSZ admission credential is protected by default.
- Never place a bearer join credential in plaintext URL options, NMT_Login fields, or an unencrypted first packet. The transport/encryption handshake must be designed and tested for both PC and mobile transports.

Sources:
- https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/PacketHandler/PacketHandler?application_version=5.8
- https://dev.epicgames.com/documentation/unreal-engine/unreal-engine-console-variables-reference
- https://dev.epicgames.com/documentation/en-us/unreal-engine/upgrading-the-lyra-starter-game-to-the-latest-engine-release-in-unreal-engine

## Ready-made source code audit

### Candidate A — PoFig Games OnlineServicesSteam

Repository: https://github.com/PoFigGames/OnlineServicesSteam
Source files inspected:
- `README.md`
- `OnlineServicesSteam.uplugin`
- `Source/OnlineSocketsSteam/Private/AuthHandlerSteam.cpp`
- `Source/OnlineSocketsSteam/Public/AuthHandlerSteam.h`
- `Source/OnlineSocketsSteam/Private/NetConnectionSteam.cpp`
- `Source/OnlineServicesSteam/Public/Steam/Wrappers/SteamUserAuth.h`
- `LICENSE`
- `NOTICE.md`

Compatibility and scope:
- README explicitly reports Unreal Engine 5.8, built and run against 5.8.3.
- Plugin descriptor version is 0.9 and marks the plugin beta.
- Platform allowlists are Win64, Mac and Linux. Android and iOS are not listed; this is not a mobile integration.
- Requires a separately obtained Steamworks SDK; README currently instructs Steamworks SDK 1.65.
- It implements Online Services v2 (OSSv2) and a Steam transport/NetDriver. It is not a drop-in component for the older OnlineSubsystemSteam API and is not an EOS Steam identity bridge.

Security behavior observed in source:
- Adds a PacketHandler authentication handshake before normal Unreal game login.
- Client asks Steam for a fresh ticket whose audience is `DedicatedServer`.
- Server validates using `BeginVerifiedAuthSession`; the Steam provider validates the ticket asynchronously.
- The handshake waits for the validation result; errors/timeouts during server-side verification close the connection.
- The Steam account proven by the handshake is exposed as `GetVerifiedAccount()`.
- On `Welcomed`, `UNetConnectionSteam` compares the account proven by the handshake with the account in Unreal's `NMT_Login`; mismatch closes the connection. This directly addresses a client claiming another account after ticket validation.
- Session is explicitly ended when the connection/handler is destroyed, to avoid a lingering Steam auth session blocking the user's next attempt.
- When using Steam Datagram Relay, the handler also checks that the Steam account in the ticket matches the peer identity vouched for by the relay.

Important fail-open cases found in source; do not adopt unmodified:
- If Steam services are absent in the world, `NotifyHandshakeBegin()` calls `BecomeReady()` and allows the connection without identity proof.
- If no local Steam account is available when requesting a ticket, `AskForTicket()` calls `BecomeReady()` without proof.
- If ticket issuance returns an error, the callback calls `BecomeReady()` instead of refusing.
- These may be acceptable for an explicitly configured no-Steam development world, but they are not acceptable for an official competitive/matchmaking server. PSZ must have an explicit mandatory-auth mode that fails closed in official matchmaking.

License:
- Repository-authored plugin code is MIT, as stated in `LICENSE`.
- Steamworks SDK is not included and is separately governed by Valve's Steamworks SDK Access Agreement and Steam Subscriber Agreement.
- Unreal Engine remains separately licensed by Epic.
- MIT applies only to the authors' own plugin code, not Valve/Epic components.

Conclusion:
- Strongest ready-made UE 5.8.3 reference found so far for Steam dedicated-server player authentication and binding verified Steam identity to Unreal's login identity.
- Not selected for direct adoption yet: beta version, OSSv2 integration scope, PC-only platform allowlist, and mandatory fail-closed hardening required.
- Candidate for a separately audited PC adapter or for copying/adapting small MIT-covered patterns after confirming no Epic/Valve source was copied and preserving notices.

### Candidate B — Engine PacketHandler and Lyra packet encryption

- UE 5.8 API documents PacketHandler's component pipeline and EncryptionComponent.
- UE networking configuration exposes required-encryption mode (`net.AllowEncryption=2`).
- Lyra provides a packet encryption sample lineage, but we have not yet audited the exact UE 5.8 source files or established a cross-platform key exchange for PSZ join credentials.
- A static symmetric secret embedded in the public client is not an acceptable solution. A production implementation needs a secure key establishment/credential-delivery design and explicit replay resistance.

## Proposed provider-neutral PSZ admission design (not implemented)

### Trust boundaries

1. Platform provider proves an external identity (Steam, Apple, Google, or other approved provider).
2. PSZ backend maps that verified identity to the canonical internal `PSZAccountId`.
3. Matchmaker selects a match and allocator reserves one specific dedicated-server instance.
4. Backend issues an admission grant bound to one account, one match, one server instance and one short expiry.
5. Dedicated server validates the grant and reservation with the trusted backend, atomically consumes the grant, and only then allows the Unreal player login.
6. The game server's Unreal login identity must match the account identity authorized by the grant. No client-provided account ID is trusted.

### Admission grant contract

Proposed fields (illustrative contract, not a chosen JWT implementation):
- `iss`: PSZ backend issuer.
- `aud`: exact PSZ admission service/server protocol.
- `sub`: canonical `PSZAccountId`.
- `match_id`: assigned match.
- `server_instance_id`: exact allocated server instance (not just region or server type).
- `reservation_id`: allocator reservation.
- `jti`: unique grant ID for replay/one-time consumption.
- `iat`, `nbf`, `exp`: bounded validity window and clock-skew policy.
- `build_id` / `protocol_version`: optional strict compatibility fields.
- `platform`: verified identity provider type; never use a client-asserted value without the verifier's result.

Signature and storage:
- Backend signs with a private key held only in the backend secret store.
- Dedicated servers receive only a public verification key or call the backend validation endpoint; never embed the signing private key in a server image or client build.
- The backend keeps the reservation and `jti` consumption state. Atomic consume must be idempotent and must reject a second use.
- If using offline signature verification, the server can verify integrity and expiry but cannot independently guarantee one-time use or current ban/revocation state. For one-time semantics, call the backend or use a server-side reservation/nonce store with a clearly defined consistency model.

### Do not send a bearer grant in plaintext

- The grant is a bearer secret. Do not put it in public URL query strings, logs, analytics, crash reports or an unencrypted initial packet.
- Use a proven authenticated encrypted transport or an audited UE PacketHandler key-establishment/encryption flow before sending it.
- A client-embedded shared symmetric secret is not secure because it can be extracted from the public game binary.
- If using a challenge-response design, bind the response to a fresh server nonce, exact server instance, match, account, expiry and client-held ephemeral key; reject reused nonces and grants. The exact cryptographic handshake remains an implementation blocker and must be reviewed/tested, not improvised.

### Provider adapters

| Adapter | Proof accepted | Server-side check | Scope |
|---|---|---|---|
| Steam PC | Steam session ticket | Steam Game Server `BeginAuthSession`/verified auth callback; bind verified SteamID to PSZAccountId | Windows/Linux dedicated servers; no mobile Steam SDK assumption |
| Apple mobile | Apple ID token or supported EOS Connect credential plus PSZ backend session | Verify through provider/EOS/PSZ backend; map provider subject to PSZAccountId | iOS |
| Google mobile | Google ID token or supported EOS Connect credential plus PSZ backend session | Verify through provider/EOS/PSZ backend; map provider subject to PSZAccountId | Android |
| Backend admission | PSZ match-bound grant | Signature/expiry plus atomic backend reservation consumption | All platforms |

Steam server auth and PSZ admission are separate checks: Steam proves the Steam identity; PSZ backend proves that this account is allowed into this exact match on this exact server.

## Rejection and replay rules

- Missing/invalid/expired ticket: refuse connection.
- Steam validation callback pending: keep connection in a bounded pending state; do not create PlayerState or gameplay actors yet.
- Steam validation error/timeout: refuse; never fall back to anonymous admission on official servers.
- Steam identity differs from the backend account binding: refuse and log a security event.
- Admission grant has wrong audience, issuer, signature, match, server ID, reservation, build, expiry or protocol: refuse.
- Already-consumed `jti`, reused nonce, duplicate reservation or stale allocation: refuse.
- Backend unavailable: fail closed for official matchmaking admission. A bounded retry can occur before timeout, but no gameplay access is granted.
- Player disconnects: end Steam auth session and release/close the backend admission lease according to the match lifecycle.
- Server process is shutting down or loses its trusted-server credentials: stop accepting new players; do not downgrade to unverified access.

## Recommended direction for PSZ

1. Keep Steam identity verification and PSZ match authorization as two independent gates.
2. Use Steam's official game-server session ticket validation for Steam PC players, or adapt a vetted implementation such as PoFig's MIT plugin only after its fail-open branches are hardened and its dependencies/build are tested.
3. Implement a single provider-neutral `IPlayerAdmissionVerifier` seam for Steam, Apple, Google and future providers. Each adapter returns a verified `PSZAccountId` plus evidence metadata; game code consumes only the canonical account ID.
4. Use a backend-issued, short-lived, server-bound, one-use admission grant for all platforms. Keep the grant out of plaintext game handshake fields and logs.
5. Run EOS on the dedicated server only with a separate trusted-server client policy/credentials, scoped to required EOS services and protected by server-side secret management/IP allowlist where feasible.
6. Do not require EOS Connect login on the dedicated server merely to prove players; the player login belongs on the client/backend identity path.
7. Do not choose a hosting provider or persistent server fleet from this authentication research. Authentication software does not provide free CPU, memory, bandwidth or server hosting.

## What remains unverified

- PoFig plugin compiles against our exact UE 5.8 distribution and selected Linux server target; its README says 5.8.3, but we have not built it.
- Whether PoFig plugin's Steam auth session can be combined cleanly with the EOS Connect PUID/account model in the same PSZ connection; source confirms Steam OSSv2 integration, not our exact dual-provider architecture.
- Steam SDR policy/availability for PSZ's mobile and non-Steam clients; do not assume the Steam-only transport works cross-platform.
- Exact mobile token verification and account-link flow, including Steam OpenID/OAuth feasibility and store/platform policy.
- UE 5.8 packet encryption key exchange for PC and mobile, including initial handshake protection and downgrade prevention.
- Backend atomic one-time grant consumption, server reservation fencing, server credential rotation and outage behavior.
- Physical device, packaged build, dedicated Linux server and replay/forgery tests.

## Verification ledger

| Item | Status |
|---|---|
| Valve session ticket + dedicated game server validation | Official documentation reviewed |
| EOS trusted-server client policy and secret handling | Official documentation reviewed |
| UE 5.8 PacketHandler API | Official API reference reviewed |
| PoFig OnlineServicesSteam UE 5.8.3 claim | README inspected; not built by us |
| PoFig auth handler source | Inspected; fail-open branches identified |
| PoFig license and third-party notices | Inspected; MIT for plugin-authored code only |
| PSZ provider-neutral admission design | Proposed; not implemented |
| Join-grant cryptographic transport | Not designed/tested to production standard yet |
| Steam/Android/iOS integrated login | Not tested |

## Key references

- Valve auth overview: https://partner.steamgames.com/doc/features/auth
- Valve ISteamUser: https://partner.steamgames.com/doc/api/isteamuser
- Valve ISteamGameServer: https://partner.steamgames.com/doc/api/isteamgameserver
- Epic client policy guide: https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/client-and-client-policy/client-policy-guide
- Epic trusted server overview: https://dev.epicgames.com/docs/dev-portal/dev-portal-intro
- Epic dedicated server EOS sample: https://dev.epicgames.com/community/learning/courses/1px/unreal-engine-the-eos-online-subsystem-oss-plugin/eK7q/unreal-engine-epic-online-services-setting-up-a-dedicated-server-to-host-eos-sessions
- UE 5.8 PacketHandler API: https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/PacketHandler/PacketHandler?application_version=5.8
- UE networking console variables: https://dev.epicgames.com/documentation/unreal-engine/unreal-engine-console-variables-reference
- PoFig OnlineServicesSteam: https://github.com/PoFigGames/OnlineServicesSteam
