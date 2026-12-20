# Cross-platform identity boundary and mobile login feasibility

## Status

Architecture and implementation-status note. The backend now contains Apple/Google first-login and account-link verification, conditional on configured audiences, plus linked-identity listing and proof-verified unlink. The proposed mobile sign-in model remains subject to product-owner approval. No production provider configuration, native UE SDK integration, or device testing is claimed.

## Current implementation in this repository

The backend already contains a Steam-first account and session path:

- `SteamTicketVerifier` verifies a Steam Web API ticket server-side and obtains the SteamID from Valve's response. The Publisher Web API key remains backend-only.
- `createSteamAuthService` finds or atomically creates a canonical PSZ account for the verified SteamID, then issues a PSZ session.
- `POST /v1/auth/steam` accepts a platform proof. Browser requests receive a Secure, HttpOnly session cookie; native requests without an Origin receive a Bearer session token.
- The canonical identity table maps a verified provider subject to one PSZ account. The Steam account store creates the account and Steam identity together.
- The account-linking workflow supports Steam, Apple and Google proofs through short-lived, single-use, session-bound challenges. Steam is always enabled; Apple and Google are enabled only when their exact audience configuration is present. The runtime does not currently wire an EOS verifier.
- The trusted match-reservation path currently resolves the player account from a provider-verified Steam identity; the runtime injects only the Steam verifier for this path. EOS is not currently wired as a runtime admission verifier, and Apple/Google login tokens are not admission proofs.

These components are backend code and automated tests. They do not prove that a UE 5.8 client calls Steamworks correctly, that a mobile build can complete a login flow, or that a production Steam AppID, Publisher API key, TLS host, database, and runtime have been configured.

## Steam authentication on PC

For the PC build distributed through Steam, the intended path is:

1. The game obtains a Steam Web API session ticket using `ISteamUser::GetAuthTicketForWebApi`.
2. The client waits for the ticket callback before submitting the ticket.
3. The client sends the ticket to the PSZ backend over HTTPS.
4. The backend calls Valve's `ISteamUserAuth/AuthenticateUserTicket` endpoint using the server-only Publisher Web API key and the actual PSZ AppID.
5. The backend trusts only the SteamID returned by Valve, maps it to a canonical PSZ account, and issues a PSZ session.

Valve documents this client-ticket/backend-verification flow. The production AppID and credentials are not configured in this repository.

## Mobile authentication: what is and is not established

The Steam mobile app being installed on a player's phone does not provide Steamworks APIs to a separate PSZ mobile game. The current backend Steam ticket endpoint expects a ticket minted by a Steamworks-capable client. We have not implemented or verified a native Steamworks ticket flow for Android or iOS.

Valve separately documents Steam OpenID 2.0 for browser-based authentication. That makes a browser-mediated Steam identity flow a possible avenue to investigate, but it is not the same as the in-game Steamworks ticket flow. A secure mobile handoff, callback validation, state/nonce binding, app deep-link handling, and production testing have not been implemented here. Do not treat a Steam OpenID redirect or a Steam app installed on the device as proof until the complete flow is implemented and verified.

## iOS App Store constraint

Apple App Store Review Guideline 4.8 says apps that use a third-party or social login service to set up or authenticate the user's primary account must also offer an equivalent login service with specified privacy properties, unless an enumerated exception applies. The guideline includes an exception for apps that exclusively use the developer's own account setup and sign-in systems.

Therefore, a mobile product that relies on Steam as its only primary login may face an App Review requirement for an additional qualifying login option. Whether a particular PSZ implementation falls within an exception is a product/legal review question; this note does not claim an exemption or guarantee approval. Sign in with Apple is one documented option that can meet the privacy-oriented intent. Apple and Google backend verifiers and account-link handlers now exist, but their production audiences, app registrations, native client integrations and final product approval remain outstanding.

## Recommended identity model to preserve cross-play

Keep one canonical PSZ account and allow multiple verified sign-in identities to resolve to it:

- Canonical PSZ account: owns game progression, inventory, sanctions, statistics, and entitlements.
- Steam identity: primary PC sign-in and ownership-related identity, verified by Valve.
- Additional mobile identity, if required: a separately verified provider identity linked to the same canonical PSZ account.
- Session: a short-lived/revocable PSZ credential issued by the backend after a provider proof succeeds. The game server and matchmaker use the canonical PSZ account ID, not a platform-specific ID.

This model preserves one game profile across platforms without requiring Steam itself to be the only authentication provider on every device. It does not require us to create separate gameplay profiles for Steam and mobile.

## Remaining work before mobile login can be called supported

1. Approve the final product sign-in policy and confirm the actual iOS/Android store requirements. The Apple/Google design in document 037 is still a proposal, not an approved product decision.
2. Register the real Apple App ID/bundle ID and Google OAuth client IDs; configure the exact `APPLE_ID_TOKEN_AUDIENCE` and `GOOGLE_ID_TOKEN_AUDIENCE` values in the backend.
3. Implement native AuthenticationServices and Credential Manager adapters, including provider-specific nonce handling and cancellation/error states.
4. Integrate the UE 5.8 reference package with the actual game module and implement Keychain, Android Keystore-backed and Windows protected credential vaults.
5. Decide and implement a supported mobile-to-Steam linking route. The current backend Steam linking proof is a Steamworks Web API ticket; a mobile Steam OpenID/browser callback flow is still research-only and is not implemented.
6. Test fresh login, returning login, linking, conflict, unlink, last-login protection, token expiry/revocation, reinstall and device migration on physical devices and in store review builds.

## Official references

- Valve, User Authentication and Ownership: https://partner.steamgames.com/doc/features/auth
- Apple, App Store Review Guidelines, section 4.8 Login Services: https://developer.apple.com/app-store/review/guidelines/
- Apple, Sign in with Apple Human Interface Guidelines: https://developer.apple.com/design/human-interface-guidelines/sign-in-with-apple/

## Verification labels

- Backend Steam ticket verifier: implemented in repository; unit-tested according to the existing CI suite. No live production Valve request is claimed.
- Canonical PSZ account creation from verified Steam identity: implemented in repository; PostgreSQL integration tests exist.
- PSZ session issuance and native Bearer/browser cookie response: implemented in repository; no production deployment is claimed.
- Steam, Apple and Google backend account linking: implemented; Apple/Google are conditional on audience configuration. No production provider setup or UE integration is claimed.
- Linked-identity listing and fresh-proof unlink: backend endpoints and PostgreSQL audit/last-login protections implemented; no game UI integration is claimed.
- Steam browser OpenID mobile handoff: research avenue only; not implemented.
- Apple/Google first-login backend: implemented and gated on configured audiences; native SDK adapters and physical-device tests are not implemented.
- UE 5.8 transfer-ready C++ reference package: present but not compiled by Unreal Build Tool; platform SDK adapters and secure vault implementations remain outstanding.
- EOS account-link/admission verifier: not wired into the current API runtime.
