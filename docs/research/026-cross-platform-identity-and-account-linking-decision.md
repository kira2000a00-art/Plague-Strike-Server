# Research 026 — Cross-Platform Identity, Account Linking and Mobile Sign-In Decision

**Project:** Plague-Strike Zombie (PSZ)  
**Branch:** `research/steamworks-backend-scope-audit`  
**Status:** architecture research and decision proposal; not a production implementation  
**Engine baseline:** Unreal Engine 5.8. Do not change without explicit project approval.  
**Platforms in scope:** Windows/Steam, Android, iOS, Linux Dedicated Server.

## 1. Executive decision

PSZ should have one canonical game account (`PSZAccountId`) and multiple verified external identity credentials attached to it. Steam, Apple, Google Play Games and EOS identifiers are provider identities, not separate PSZ accounts and not bearer credentials.

Recommended direction:

1. **Windows PC:** use Steam as the native sign-in experience and verify Steam tickets on the trusted backend. EOS Connect may be used as a cross-platform service identity layer if UE 5.8 testing confirms the exact Steam ticket handoff and server model.
2. **Android:** support a server-verifiable Google identity flow. Google Play Games Services can provide a one-time server auth code for backend exchange and verification. EOS Connect's Google provider is a separate candidate that must be tested and configured; do not assume the two flows are interchangeable.
3. **iOS:** support a server-verifiable Apple identity flow. GameKit can provide an identity-verification signature for a developer-operated authentication server. EOS Connect's Apple provider is another candidate requiring separate validation.
4. **Account linking:** require a player to authenticate to the existing PSZ account and separately prove control of the new provider identity. Link only after explicit confirmation, conflict checks and an audit record.
5. **Steam on mobile:** do not make Steam OAuth a launch dependency. Steam browser OpenID can prove a Steam account to a backend for linking, but it is not a Steam game-session ticket and does not establish game ownership. Any EOS Steam OAuth route requires current provider approval and exact flow verification.
6. **EOS:** treat EOS Connect as a candidate federation/service layer, not the canonical PSZ account database. EOS Product User IDs must be mapped to PSZ accounts only after verified provider authentication and conflict-safe linking.

This preserves the desired single PSZ identity across platforms without claiming that Steam itself provides a universal mobile sign-in method.

## 2. Product invariants

- A player has one canonical PSZ account across Windows, Android and iOS.
- A provider identity may belong to at most one PSZ account.
- A PSZ account may have at most one active identity per provider unless a future explicit product decision changes that rule.
- No client-supplied SteamID64, EOS PUID, Google Player ID, Apple player ID or account ID is accepted as proof of control.
- Authentication proof is verified by a trusted backend/provider API before identity mapping.
- Linking two already-existing PSZ accounts must never silently merge progression, purchases, sanctions, inventory, competitive history or privacy records.
- An identity conflict fails closed and enters a deliberate recovery/support process.
- Device ID is a convenience/recovery aid only; it is not the sole portable account credential.
- Provider outage must not cause account duplication or fallback to an unverified client identity.
- Authentication provider, purchase platform and entitlement ownership are separate concepts. A successful sign-in does not prove ownership of a paid platform copy or entitlement.
- EOS PUID, SteamID64 and provider subject values are identifiers; possession of the identifier alone grants no access.

## 3. Current repository audit

Audited branch head before this document: `063ea3f1da0f51de04a7cf13299dc21140715e8d`.

### 3.1 What exists in source

- `src/steam-auth-service.ts` verifies a Steam proof through an injected `PlatformIdentityVerifier`, requires a 17-digit Steam subject, finds or creates an account keyed to that Steam identity, and issues a PSZ session.
- `src/account-identity-linking.ts` provides a session-bound, expiring, single-use account-link challenge service. It supports provider values `steam` and `eos`, but only if a matching verifier is injected.
- `src/account-identity-link-http-handler.ts` exposes the challenge workflow with authenticated session context, browser Origin/CSRF protections, native Bearer session support, bounded bodies and rate limiting.
- `src/postgres-player-account-identity-store.ts` performs read-only mapping from a verified provider subject to an existing PSZ account.
- `migrations/005_account_platform_identities.sql` currently allows only provider values `steam` and `eos`, enforces a unique provider subject and one identity per provider per account.
- `migrations/011_canonical_accounts.sql` introduces canonical account rows and restrictive foreign keys.
- `docs/architecture/010-canonical-platform-account-mapping.md` documents that reservation resolution is read-only and denies access when no verified identity link exists.
- `docs/architecture/011-secure-account-identity-linking.md` documents challenge binding, one-time use, provider immutability and transactional audit behavior.

### 3.2 What is not implemented or not established

- No Google Play Games or Apple GameKit verifier is present in the inspected backend.
- No Google, Apple or Steam OAuth/OpenID account-link route is shown as enabled in the current HTTP runtime.
- No EOS Connect login, EOS PUID mapping or EOS identity verifier is wired into the inspected runtime.
- The schema currently rejects `google`, `apple` and `gamecenter` provider values.
- The current Steam authentication service creates a PSZ account when a verified Steam identity is first seen. A mobile-first account cannot automatically be assumed to resolve to that same account until a verified link has been completed.
- No account merge workflow is implemented. The existing link workflow intentionally does not merge accounts.
- No UE 5.8 Windows build, Linux Dedicated Server build, Android device test or iOS device test is claimed by this audit.

**Important distinction:** the presence of generic verifier interfaces and an `eos` provider enum does not prove that EOS Connect or mobile providers are integrated.

## 4. Provider capability facts

### 4.1 Steam

Valve documents Steam Session Tickets, Web API tickets, Encrypted Application Tickets and browser OpenID as distinct authentication mechanisms.

- A game client can obtain a Web API ticket with `GetAuthTicketForWebApi`; the backend verifies it through Valve's `ISteamUserAuth/AuthenticateUserTicket` endpoint.
- A ticket identity string is part of the ticket's intended audience. A ticket minted for EOS Connect must not be reused as a backend ticket.
- Steam OpenID 2.0 is a browser identity proof. It does not produce the in-game Steam ticket used for game-server authentication.
- Steam identity proof is not itself an ownership check; ownership must be verified separately if PSZ requires it.

Source: Valve, User Authentication and Ownership: https://partner.steamgames.com/doc/features/auth

### 4.2 Google Play Games Services

Google documents a server-side access flow in which the Android client requests a server auth code using the game server's OAuth client ID, sends that code to the backend, and the backend exchanges it and verifies the player through Play Games Services APIs.

- The backend must use the game-server OAuth client ID, not the Android application's client ID, for the documented server access flow.
- The server auth code is an exchange credential, not a permanent PSZ account identifier.
- Persist the provider's stable verified subject only after backend verification; do not trust a client-supplied player ID.

Source: Android Developers, Server-side access to Google Play Games Services: https://developer.android.com/games/pgs/android/server-access

### 4.3 Apple Game Center

Apple's GameKit documentation distinguishes initializing a Game Center player from authenticating that player to a developer's own server.

- For server authentication, GameKit provides an identity-verification signature payload containing public key URL, signature, salt, timestamp, teamPlayerID and bundle ID.
- The developer's server verifies the signed data, checks timestamp freshness, obtains and verifies Apple's signing key and validates the signature.
- Apple notes that Game Center is not a single sign-on authentication service. It should not be treated as a general web SSO provider.
- The signed player identifier and bundle context must be validated server-side; nicknames and other profile data are not proof of identity.

Source: Apple, Authenticating a player: https://developer.apple.com/documentation/gamekit/authenticating-a-player  
Source: Apple, fetchItems(forIdentityVerificationSignature:): https://developer.apple.com/documentation/gamekit/gklocalplayer/fetchitems%28foridentityverificationsignature%3A%29

### 4.4 Epic Online Services Connect

Epic documents EOS Connect identity providers including Steam, Apple and Google. EOS Connect can authenticate external platform identities and create/link EOS Product User IDs.

- EOS Connect is distinct from Epic Account Services; an Epic Games account is not automatically required for EOS Game Services.
- EOS Connect can create a PUID for a first-time external identity and link another provider identity to an existing PUID through a separate flow.
- The exact provider configuration, credential type, token audience and platform support must be verified for each target platform.
- EOS Connect linking is not a substitute for PSZ's own canonical account conflict policy, account recovery, purchase ownership checks or deletion workflow.

Sources:
- Epic, Identity Provider Management: https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/identity-provider-management?lang=en-US
- Epic, EOS Overview: https://dev.epicgames.com/docs/epic-online-services/eos-overview?lang=en-US

## 5. Identity topology options

### Option A — PSZ canonical account with native provider verifiers

PSZ backend verifies Steam, Google and Apple credentials independently and maps each verified subject to one `PSZAccountId`.

Advantages:
- PSZ controls canonical account lifecycle, linking, recovery and deletion.
- No mandatory dependency on EOS for authentication.
- Provider outages can be isolated by provider.
- Existing Steam-first backend model can be extended incrementally.

Costs/risks:
- PSZ must maintain and security-review each provider verifier.
- Provider SDK/API changes require separate integration work.
- Cross-platform social/session services would still need their own provider choice.

### Option B — EOS Connect as the common external identity layer

Each platform authenticates through an EOS-supported provider; EOS Connect returns a PUID; PSZ maps that verified PUID to its canonical account.

Advantages:
- A shared external identity interface may reduce per-platform identity branching in game services.
- Epic documents Steam, Apple and Google identity providers.
- PUID can provide a common EOS identity for selected EOS Game Services.

Costs/risks:
- EOS configuration, SDK/plugin compatibility and provider token flows become critical dependencies.
- PSZ still needs its own account, privacy, recovery, commerce and sanction authority.
- Existing backend currently does not implement EOS Connect verification or PUID mapping.
- Exact UE 5.8 and Linux Dedicated Server behavior must be tested; current documentation alone is not a successful integration test.

### Option C — Hybrid: native platform login + optional EOS Connect

Use native provider authentication as the account proof and optionally exchange/link the same provider identity with EOS Connect for EOS services.

Advantages:
- PSZ can keep its own canonical identity authority.
- EOS services can be adopted selectively.
- Provider-specific recovery and linking remain under PSZ policy.

Costs/risks:
- More than one proof flow and mapping must be secured.
- Must prevent a mismatch where Steam identity A is linked to PSZ account X but EOS PUID B is linked to PSZ account Y.
- Requires transactional cross-system linking design and reconciliation.

### Recommendation

Prefer **Option C as the target architecture**, with a minimal Option A implementation path first. Keep EOS Connect optional until UE 5.8 and server-side flows are verified. Do not make a new EOS PUID the PSZ canonical account ID.

## 6. Proposed provider rollout

### Phase 1 — Windows Steam

1. Keep the existing Steam proof verification and session issuance.
2. Verify Steam ticket audience, freshness, replay behavior and server-only Publisher Key handling.
3. Ensure the EOS ticket audience and PSZ backend ticket audience are separate if EOS Connect is used.
4. Keep platform ownership verification separate from login.
5. Test first login, repeat login, revoked/invalid ticket, provider outage and account already linked elsewhere.

### Phase 2 — Android Google

1. Choose either direct Google Play Games server-side verification or EOS Connect Google; do not implement both as competing default login paths without a clear product need.
2. If direct PGS: client requests server auth code; backend exchanges it and verifies the player through the documented API.
3. Store only verified provider subject and minimum required provider metadata.
4. Link the Google identity to an existing PSZ account through a fresh authenticated session and explicit confirmation.
5. Test device replacement, account switching, code replay, OAuth client misconfiguration, revoked consent and provider outage.

### Phase 3 — iOS Apple

1. Choose either direct GameKit identity-verification signature or EOS Connect Apple after testing; do not treat Game Center initialization alone as backend authentication.
2. If direct GameKit: verify Apple's signed payload server-side, including public key signature, bundle ID, player ID, salt and timestamp freshness.
3. Define the exact identifier scope (teamPlayerID or gamePlayerID) and ensure it is stable for the intended PSZ title/team.
4. Link only through the authenticated PSZ account-link challenge.
5. Test sign-out, Game Center account change, device replacement, key cache expiry and signature replay.

### Phase 4 — Cross-platform recovery and continuity

- Provide a recovery route that does not depend on the old device.
- Encourage linking at least one portable provider before a player invests significant progression or purchases.
- Do not force a second account registration if the player is already authenticated to an existing PSZ account.
- If two existing PSZ accounts are discovered, stop automatic linking and route to a separately approved recovery/merge process.
- Revoke active PSZ sessions after account recovery or suspected compromise, consistent with Research 023.

## 7. Account linking state machine

Proposed states:

1. `unauthenticated`: no PSZ session; cannot link.
2. `psz_session_verified`: existing PSZ account authenticated.
3. `link_challenge_issued`: challenge bound to account, session, provider and expiry.
4. `provider_proof_verified`: provider proof validated by trusted verifier.
5. `conflict_check_passed`: provider subject is not linked to another PSZ account and account has no conflicting identity for that provider.
6. `user_confirmation_pending`: user sees the provider/account being linked and explicitly confirms.
7. `linked`: provider mapping and audit record committed atomically.
8. `rejected_or_expired`: no mapping is created; challenge is consumed/expired.
9. `recovery_required`: identity belongs to another PSZ account or account ownership is uncertain.

Never reveal sensitive account details in conflict responses. Return a generic conflict and provide a safe recovery/support route.

## 8. Account merge policy

Account merge is a separate high-risk product operation, not an extension of identity linking.

Before any merge implementation, define:
- authoritative owner verification for both accounts;
- treatment of paid entitlements, consumables, refunds and chargebacks;
- progression, XP, unlocks, stats, competitive ratings and match history;
- sanctions, reports, appeals and fraud/security records;
- friends, blocks, notifications and privacy preferences;
- duplicate provider identities and provider-side PUID limitations;
- rollback strategy and audit trail;
- user-facing disclosure and explicit confirmation.

Default policy for initial release: **no automated account merge**. If a provider identity is already linked elsewhere, deny the link and require recovery/support review. Do not merge balances or duplicate entitlements automatically.

## 9. Data model evolution proposal (not a migration)

The current `account_platform_identities` provider check allows only `steam` and `eos`. A future schema change may need a provider enum/check that supports explicit types such as:

- `steam`
- `eos`
- `google_play_games`
- `apple_game_center`
- `apple_id` (only if a separate Sign in with Apple flow is selected)
- `device_id` (if EOS Device ID is selected, with restricted recovery semantics)

Do not add all provider values preemptively. Add only the provider(s) that have a chosen flow, backend verifier, tests and deployment configuration.

Recommended identity record fields:
- provider and provider subject;
- canonical PSZ account ID;
- linked timestamp and linking method/version;
- verification timestamp and verifier version;
- provider-specific subject scope/tenant/bundle/application context where required;
- status/revocation state;
- audit reference.

Do not store raw OAuth authorization codes, Apple signatures, Steam tickets, refresh tokens or provider access tokens in the identity table. If a provider refresh token is genuinely required, store it in a separate encrypted credential store with narrowly scoped access, rotation and deletion behavior.

## 10. Security requirements

- Verify every credential server-side against the correct provider and application/project configuration.
- Bind each proof to the intended client/application, environment and challenge audience.
- Enforce short freshness windows and one-time/replay controls where the provider flow supports them.
- Never accept client-supplied provider subject as authoritative.
- Use TLS, bounded request bodies, strict content types, rate limits and generic auth failure responses.
- Keep provider secrets, publisher keys, OAuth client secrets, EOS server credentials and signing keys server-side only.
- Use separate credentials for development, staging and production.
- Redact proofs, auth codes, tokens, signatures, PUIDs and full provider responses from application logs.
- Require recent PSZ reauthentication for adding/removing a provider identity.
- Notify the account through a trusted channel after linking/unlinking or recovery.
- Record who/what initiated the change, provider, result, time and request correlation ID in an append-only audit trail.
- Do not allow account linking to bypass global sanctions or purchase/entitlement ownership checks.

## 11. Steam on mobile: decision boundary

Three concepts must remain distinct:

1. **Steam OpenID browser sign-in:** can establish a SteamID for a backend account-linking action.
2. **Steam Web API ticket:** proves a Steam client session to a backend using Valve's documented verification API.
3. **Steam ownership check:** separately determines whether the Steam account owns the relevant AppID.

A mobile browser-based Steam OpenID flow may help a player attach a Steam identity to an existing PSZ account, but it does not prove that the mobile app is entitled to run a Steam-purchased copy, and it does not automatically provide EOS's Steam session-ticket credential.

Do not advertise "Steam login on Android/iOS" as an implemented or approved feature until the exact Valve/Epic route, platform policies, user experience and account-link semantics have been confirmed.

## 12. Operational and support requirements

- Show linked providers in account settings with safe provider labels, not raw subject IDs.
- Show the player which account is currently active before linking another provider.
- Provide unlink only if another usable recovery method remains, or require a stronger recovery procedure.
- Do not let players unlink the only identity and strand their account.
- Rate-limit link attempts and impose cooldowns after repeated conflicts.
- Notify users of new links, unlinking, recovery and suspicious identity changes.
- Support must not manually reassign an identity based only on display name, email claim or screenshot.
- Support resolution must follow Research 023 identity-verification and audit rules.
- Deletion must revoke/unlink applicable provider mappings and process retained data under the Research 023 retention/legal-hold policy.

## 13. Verification matrix

| Test | Required result | Current status |
|---|---|---|
| Steam Web API ticket verification | Backend accepts valid audience-bound ticket and rejects wrong audience/replay | Existing Steam auth source exists; full live provider verification not proven by this audit |
| Google PGS server auth code exchange | Backend verifies code and resolves stable provider subject | Not implemented/tested |
| Apple GameKit signature | Backend validates signature, bundle context and timestamp | Not implemented/tested |
| EOS Connect Steam/Google/Apple | Correct external credential and PUID flow per platform | Not wired into runtime/tested |
| Duplicate provider subject | Unique mapping; no reassignment | DB constraints exist for Steam/EOS |
| Two PSZ accounts with conflicting provider links | Generic conflict; no merge | Existing link workflow fails closed; recovery flow not implemented |
| Challenge replay/expiry/session change | Rejected | Existing challenge design documents/tests these controls; provider-specific mobile flows absent |
| Device replacement | Player recovers same PSZ account via another verified provider | Not implemented/tested |
| Account deletion | Provider mapping and processor data handled consistently | Research 023 design only |
| UE 5.8 Windows client + Linux server | End-to-end login and admission | Not tested; PC not yet available |
| Android/iOS physical devices | Native provider auth and account continuity | Not tested |

## 14. Decisions still required

1. Whether EOS Connect is required for launch or remains optional.
2. Whether Android uses direct Google Play Games verification or EOS Connect Google.
3. Whether iOS uses GameKit signature verification or EOS Connect Apple.
4. Whether a separate Sign in with Apple flow is needed; Game Center and Sign in with Apple are not interchangeable.
5. Whether Steam browser OpenID linking is included in mobile launch UX.
6. Whether Steam mobile OAuth can be approved for PSZ's exact use case.
7. Whether a player must link a portable provider before cross-device progression is enabled.
8. Whether multiple identities per provider are ever allowed.
9. Whether account merge is prohibited for launch (recommended) or supported under a separately approved process.

## 15. Implementation sequence

1. Preserve current Steam login behavior while documenting its exact proof audience and ownership boundary.
2. Add architecture decision records for the chosen mobile provider flows before schema changes.
3. Implement one mobile provider verifier at a time with provider-specific unit tests and sandbox/device verification.
4. Extend provider schema only after a verifier and end-to-end account-link tests exist.
5. Add user-facing linked-account settings, notifications and recovery support.
6. Test account conflict, provider outage, device replacement, unlinking and deletion.
7. Validate UE 5.8 client plugin support and Linux Dedicated Server behavior before declaring the integration production-ready.
8. Revisit EOS Connect only after proving its operational value relative to direct provider verification.

## 16. Sources

Official primary documentation:

1. Valve — User Authentication and Ownership: https://partner.steamgames.com/doc/features/auth
2. Epic — Identity Provider Management: https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/identity-provider-management?lang=en-US
3. Epic — EOS Overview: https://dev.epicgames.com/docs/epic-online-services/eos-overview?lang=en-US
4. Android Developers — Server-side access to Google Play Games Services: https://developer.android.com/games/pgs/android/server-access
5. Apple Developer — Authenticating a player: https://developer.apple.com/documentation/gamekit/authenticating-a-player
6. Apple Developer — fetchItems(forIdentityVerificationSignature:): https://developer.apple.com/documentation/gamekit/gklocalplayer/fetchitems%28foridentityverificationsignature%3A%29

### Source interpretation notes

- Provider support in EOS documentation does not prove a particular UE 5.8 plugin path or production configuration has been tested.
- Game Center authentication is not equivalent to a general SSO provider; use Apple's documented signed identity payload when authenticating to a developer-operated server.
- Google Play Games server auth codes must be exchanged/verified server-side; the code itself is not a PSZ account ID.
- Steam browser OpenID, Steam Web API tickets and Steam ownership checks are distinct mechanisms.
- Platform availability, review requirements and provider terms can change; confirm current requirements before release.

---

**Verification label:** source-inspected / research-only. No provider verifier, schema migration, mobile SDK, EOS integration, account merge, UI or live platform authentication was implemented or tested by this document.
