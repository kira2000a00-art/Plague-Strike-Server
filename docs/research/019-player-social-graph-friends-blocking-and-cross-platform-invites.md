# Research 019 — Player Social Graph, Friend Relationships, Blocking and Cross-Platform Invites

**Status:** Research/design only  
**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Branch:** `research/steamworks-backend-scope-audit`  
**Engine constraint:** Unreal Engine 5.8 remains fixed  
**Platforms in scope:** Windows PC, Android and iOS  
**Authority model:** PSZ canonical account + backend policy; platform services are optional adapters

---

## 1. Purpose and scope

This document defines a provider-neutral social layer for Plague-Strike Zombie (PSZ): player discovery, friend requests, accepted relationships, removal, blocking, recently-met players and invitations to parties or game sessions.

It deliberately separates social relationships from the systems already covered elsewhere:

- Research 015 owns matchmaking tickets, party-atomic queueing and match formation.
- Research 016 owns account/device sessions, presence, reconnect and match participation.
- Research 017 owns competitive records and match history.
- Research 018 owns progression, rewards, cosmetics and loadouts.
- Research 023 owns reports, moderation, sanctions and appeals.
- Research 024 owns account security and provider linking/unlinking.
- Research 025 owns privacy and data lifecycle.
- Research 014 owns commerce; no commerce feature is proposed here.

This document does not select chat, voice, clans/guilds, public profiles, friend caps, player search visibility defaults, or a platform provider for the social graph.

## 2. Executive recommendation

Use a **PSZ-owned social relationship graph keyed by canonical PSZ account IDs** as the cross-platform source of truth, if the product approves an in-game friends feature.

Steam Friends, EOS Friends and Apple Game Center may be optional discovery/invitation adapters where the player has authenticated the relevant provider and granted required permissions. They must not silently become the canonical PSZ relationship database.

Reasons:

1. A Steam friend relationship is tied to Steam identities and Steam account settings; it does not by itself establish a relationship between two canonical PSZ accounts on Android or iOS.
2. EOS Friends is an Epic Account Services feature. Epic documents Epic Account Services authentication and player consent as prerequisites for access to the friends list.
3. Apple Game Center friend access is permission-gated and privacy-filtered: a game only sees friends who also grant access to that game.
4. A PSZ-owned relationship can survive a supported provider change or cross-platform login, provided account linking has been securely completed under Research 024.
5. Platform-native social APIs can improve convenience, but their results must be mapped to verified PSZ accounts before they authorize a PSZ party or session action.

**Important unresolved product choice:** The user's desired Steam-only identity on PC and mobile has not been technically established. This research does not assume that Steam credentials, Steam Friends, Steam Overlay or Steam identity APIs are available on Android/iOS.

## 3. Verified current repository state

The current `main` tree was inspected, including the API router, account identity contracts/store and account migrations.

Observed in the current source:

- The HTTP application routes Steam authentication, session management and account-link operations. It has no social/friends/block/invitation route.
- Canonical `accounts` records and provider identity mappings exist.
- The current account-platform identity migration permits `steam` and `eos` provider identifiers.
- The player-account identity store resolves a verified provider subject to a canonical account ID.
- The repository contains no social-graph migration, friend relationship store, block store, recent-player store, social notification service or social API handler in the inspected source tree.

This is a bounded repository inspection, not a claim that no such feature exists in any external service or uninspected system. No runtime feature was added by this document.

## 4. Social domain model

Keep these concepts separate:

| Concept | Meaning | Authority |
|---|---|---|
| Canonical player | PSZ account and public-safe profile identifier | PSZ account service |
| Friend request | Pending request from one PSZ account to another | PSZ social service |
| Friendship | Accepted, mutual relationship | PSZ social service |
| Block | One-way restriction created by an account | PSZ social service |
| Recently met | Derived record of a shared eligible PSZ session | PSZ match/session records |
| Party membership | Temporary group preparing to queue/play | Party service / Research 015 |
| Session invitation | Invitation to a specific party/lobby/session | Party/session service |
| Presence | Online/away/in-game state with visibility rules | Presence service / Research 016 |
| Platform friend | Relationship in Steam/EOS/Game Center | Respective provider |
| Report/sanction | Safety workflow and enforcement decision | Research 023 |

A friend is not automatically in the player's party. A party member is not automatically a friend. A session invitation is not a friend request. A platform friend is not automatically a PSZ friend.

## 5. Canonical identity and cross-platform mapping

All PSZ social relationships should reference the immutable canonical `account_id`, never a SteamID, EOS Product User ID, Game Center identifier, display name or device identifier.

Provider mapping flow:

1. Authenticate the player through a supported provider.
2. Resolve the verified provider subject to exactly one canonical PSZ account.
3. Require the separate account-linking flow and its safeguards before attaching another provider identity.
4. Perform social operations only against the canonical account ID from the authenticated session.
5. Treat user-supplied account IDs, provider IDs and display names as lookup hints, never proof of identity or authorization.

Do not merge two PSZ social graphs merely because two external identities appear similar. Account merge/recovery rules remain under Research 024 and require verified ownership, collision handling, audit and appeal/support procedures.

### 5.1 Player discovery

Potential discovery methods (not selected):

- Exact PSZ friend code / invite code.
- Exact unique PSZ handle.
- Recently-met list.
- Platform friend list where provider consent and verified identity mapping permit it.

Avoid unrestricted public enumeration of canonical account IDs. Search should be exact or tightly rate-limited, return only a minimal public-safe profile, and respect account discoverability settings and blocks.

A display name is not a stable identity key. Names may be duplicated or changed; friend requests must bind to the canonical account selected by the user and display a confirmation step to reduce impersonation.

## 6. Friend relationship lifecycle

Recommended state model:

`NONE → OUTGOING_PENDING → FRIEND`  
`NONE → INCOMING_PENDING → FRIEND`  
`OUTGOING_PENDING → NONE` (cancel)  
`INCOMING_PENDING → NONE` (decline)  
`FRIEND → NONE` (remove)

The backend must normalize the pair so that only one pending request exists for a given unordered account pair. If A has sent a request to B and B sends one to A, the second action should resolve deterministically (for example, convert to accepted friendship after explicit confirmation) rather than create two competing rows.

Required controls:

- No self-friendship.
- No duplicate pending requests or duplicate friendship edges.
- Atomic accept/decline/cancel/remove transitions.
- Idempotency for retried client requests.
- Rate limits per account, target and network risk bucket.
- Configurable request quotas and cooldowns, values not selected here.
- Privacy-aware error responses that do not reveal whether a hidden account exists.
- A block check before creating or accepting a relationship.
- Audit events for relationship changes without logging authentication tokens or unnecessary personal data.

Friendship should be represented as one canonical undirected edge or as two consistently maintained directional views. Do not allow independent contradictory states for the two sides.

## 7. Blocking semantics

Blocking is a player-controlled safety preference, not a moderation sanction and not a global ban.

A block is directional: A blocks B. The UI may show A that B is blocked; it must not reveal private details about A's block list to B.

Recommended enforcement across PSZ-controlled surfaces:

- Prevent new friend requests in either direction while a block exists.
- Remove or suspend an existing friendship when either party blocks the other.
- Prevent party/session invitations from the blocker to the blocked player and vice versa.
- Prevent the blocked player from joining a party/session through an invite from the blocker.
- Hide or suppress presence and discoverability data between the pair where feasible.
- Suppress future social notifications and direct social interactions between the pair.
- Apply the policy consistently across PC, Android and iOS because the block is attached to canonical PSZ accounts.

Blocking does not automatically:
- kick a player from an active official match;
- impose a gameplay sanction;
- ban a player from all PSZ services;
- delete match results or moderation evidence;
- guarantee prevention of encountering the player in a public matchmaking pool.

If matchmaking avoidance is desired, define it as a separate, capacity-aware product policy under Research 015. Do not promise that a block guarantees the two players will never share a public match.

Where platform-native block features exist, PSZ may optionally mirror a user-initiated block, but must not silently remove or overwrite the provider's own relationship state. Provider synchronization failures must not weaken PSZ's own block enforcement.

## 8. Recently-met players

A recently-met list may help players add teammates after a match. It should be derived from trusted PSZ session/match participation, not client-submitted claims.

Candidate inclusion policy:

- Include only accounts that actually shared an eligible PSZ session.
- Exclude self, already-blocked accounts and accounts that opted out where applicable.
- Do not expose private account data or hidden provider identifiers.
- Use a bounded retention window and list size, both still undecided.
- Deduplicate repeated encounters and order by last eligible encounter.
- Do not treat an encounter as evidence of misconduct or as a friend request.

Community-server encounters and official-match encounters may have different provenance. The product must decide whether community-server encounters appear in the same list. They must never be used as proof of official competitive participation.

## 9. Party and session invitations

Social invitation transport must remain separate from party/matchmaking authority.

Recommended flow:

1. Authenticated inviter selects a PSZ friend.
2. Backend checks both canonical accounts, block state, inviter permissions, recipient privacy, current party/session capacity and invitation rate limits.
3. Party service creates a short-lived invitation bound to a specific party/session ID and revision.
4. Recipient accepts or declines through an authenticated request.
5. Party service revalidates that the invitation is unexpired, unused, intended for that account and still compatible with the current party state.
6. Only then is the recipient added to the party or session.
7. If the party enters matchmaking, Research 015 governs the atomic party ticket and roster reservation.

An invitation must not contain a reusable server address, admission secret or long-lived credential. Accepting a social invitation is not equivalent to joining an official Dedicated Server. The normal match reservation and server admission protocol remains mandatory.

### 9.1 Invitation state

Suggested states:

`PENDING → ACCEPTED`  
`PENDING → DECLINED`  
`PENDING → REVOKED`  
`PENDING → EXPIRED`  
`PENDING → INVALIDATED` (party disbanded, full, inviter removed, policy changed)

Use a unique invitation ID, recipient binding, party/session revision, expiry, one-time acceptance and idempotency key. Do not expose whether another player is online if their presence visibility forbids it.

## 10. Platform capability assessment

### 10.1 Steamworks

Valve's `ISteamFriends` exposes Steam friend relationships and Steam Overlay actions. The API includes friend invite/accept/ignore-related overlay actions and callbacks for lobby/game join requests. Steam matchmaking documentation describes inviting a Steam friend to a lobby and the Overlay invite dialog.

PSZ implications:

- Steam friends are useful as a PC convenience surface.
- Steam Overlay invitations are tied to Steam lobby/session concepts and must be adapted to the PSZ party/session lifecycle.
- Steam friend relationship does not automatically establish a canonical PSZ friendship.
- Do not assume the Steam Overlay or Steam friends UI exists on mobile.
- A Steam callback or command-line join request is untrusted intent; PSZ must revalidate the target party/session and admission policy.

### 10.2 Epic Online Services

Epic documents the EOS Friends Interface as an Epic Account Services feature. It requires an Epic Account Services application and player consent to access friends-list data. EOS also documents presence and social overlay as separate social capabilities.

PSZ implications:

- EOS Friends is not a universal anonymous cross-platform friend graph.
- Do not require Epic Account Services solely because EOS Connect or EOS Sessions may be evaluated elsewhere.
- Do not assume a PSZ account has an Epic Account Services identity or consent.
- Treat EOS data as an optional provider source and map only verified linked identities.
- Verify product configuration, consent UX, supported platforms and UE 5.8 plugin compatibility in a prototype before selecting it.

### 10.3 Apple Game Center

Apple documents privacy-friendly access to Game Center friends. Access requires player permission, and the game only sees friends who also grant the game access. Players can revoke sharing of their friends list in system settings.

PSZ implications:

- Game Center cannot be treated as a complete cross-platform social graph.
- A friend may be absent because they did not grant permission, not because they have no relationship with the player.
- Do not bypass Game Center privacy controls by scraping or inferring friend lists.
- A PSZ-native friend code/handle flow may be needed for cross-platform discovery on iOS, subject to platform policy and privacy review.

### 10.4 Unreal Engine 5.8

The UE 5.8 Online Services API reference exposes social-related types and operations including friend queries, friend information, accept/reject friend invite, block/unblock users, blocked-user queries, session invites and presence-related structures.

Epic labels the Online Services plugin as Beta in its overview. The presence/friends API surface does not prove that every provider implements every operation or that all features work identically on Windows, Android and iOS.

The older Online Subsystem Friends documentation describes provider-backed friends lists, invitations, recently-met players and block lists. Detailed behavior and API availability must be checked against the exact UE 5.8 source/plugin configuration; do not copy a 5.9 setup guide as verified 5.8 implementation instructions.

**Conclusion:** UE interfaces can provide an abstraction, but PSZ still needs a canonical cross-platform policy and provider capability matrix. No UE 5.8 integration is selected or tested.

## 11. Proposed service boundaries and data model

Conceptual records only; these are not existing migrations.

| Record | Purpose |
|---|---|
| `social_friend_requests` | Directional request, status, created/updated/expiry timestamps |
| `social_friendships` | Canonical accepted relationship edge |
| `social_blocks` | Directional blocker → blocked account relationship |
| `social_recent_encounters` | Derived eligible shared-session reference and last-seen timestamp |
| `social_invites` | Short-lived party/session invitation with recipient and revision binding |
| `social_privacy_settings` | Discovery, friend-request and presence visibility preferences |
| `social_provider_links` | Optional provider relationship mapping/status, not canonical friendship |
| `social_outbox` | Retryable notifications/provider projection events |
| `social_audit_events` | Security-relevant relationship and administrative changes |

Suggested unique constraints:

- One request direction per account pair and active request state.
- One friendship edge per unordered account pair.
- One directional block per blocker/blocked pair.
- One active invitation per defined recipient/party context, subject to product rules.
- Unique idempotency key per mutation source.

All account references should be foreign keys to canonical `accounts` with deliberate deletion behavior. Account deletion, retention, tombstones and export must follow Research 025; do not cascade-delete audit or legally retained records without an approved policy.

## 12. API surface proposal

Conceptual routes only; no route is implemented.

| Operation | Caller | Core validation |
|---|---|---|
| Search player | Authenticated client | Discoverability, minimal result, rate limit |
| Send friend request | Authenticated client | Canonical identity, no self, no block, quota |
| Accept/decline request | Authenticated recipient | Recipient ownership, current state, idempotency |
| Cancel request | Authenticated sender | Sender ownership, current state |
| Remove friend | Either party | Relationship exists, atomic edge removal |
| List friends | Authenticated account | Privacy-filtered, paginated |
| Block/unblock player | Authenticated account | No self, idempotent, immediate enforcement |
| List blocked players | Authenticated account | Own block list only |
| List recent players | Authenticated account | Eligible encounters and privacy filters |
| Create party invite | Party-authorized member | Party role, capacity, block/privacy checks |
| Accept/decline party invite | Intended recipient | Recipient binding, expiry, party revision |
| Update social privacy | Authenticated account | Allowed enumerated values, audit |

Do not accept a client-supplied `account_id` as the acting identity. Derive actor identity from the authenticated PSZ session. For target identity, resolve a user-selected handle/code through a privacy-safe lookup and then bind the mutation to the resolved canonical ID.

## 13. Notifications and delivery

Friend requests and party invitations may require notifications, but delivery is not authority.

- Persist the state transition before attempting push/in-app delivery.
- Use an outbox for retryable notifications.
- Deduplicate by event ID.
- Do not include sensitive account data, invite secrets or server admission tokens in push payloads.
- Deep links should carry an opaque, short-lived reference; the client must fetch current state after authentication.
- Respect notification preferences, blocks and platform notification permissions.
- A failed notification must not roll back a valid relationship or invitation state.
- A delayed notification must not revive an expired/revoked invitation.

Push notification providers and delivery vendors are not selected.

## 14. Abuse, privacy and security controls

Threats and controls:

| Threat | Control |
|---|---|
| Friend-request spam | Per-account/target quotas, cooldowns, abuse monitoring |
| Account enumeration | Exact search, privacy-aware responses, rate limits |
| Impersonation | Stable canonical IDs, confirmation UI, verified handle ownership |
| Block bypass | Central policy check on every social operation and entry point |
| Invite replay | Recipient binding, one-time state transition, expiry and idempotency |
| Party race | Party revision check and atomic membership mutation |
| Cross-provider confusion | Verified provider mapping; no display-name matching |
| Notification leakage | Minimal payloads, authenticated fetch, no secrets in push |
| Presence stalking | Visibility controls and minimized precision |
| Social graph scraping | Pagination limits, quotas, no bulk export endpoint |
| Admin misuse | Least privilege, reason codes, immutable audit and review |
| Deleted-account resurrection | Tombstones and restore reconciliation under Research 025 |

Do not use social graph data for unrelated advertising, profiling or hidden matchmaking discrimination. Any future use for matchmaking avoidance, recommendations or trust signals needs a documented purpose, minimization, transparency and privacy review.

## 15. Presence and privacy interaction

Presence is covered by Research 016; this document only defines social visibility boundaries.

Suggested presence visibility categories (not selected): everyone, friends only, nobody. Do not assume that a provider's presence visibility setting can be overridden by PSZ. A user who hides presence should not become discoverable through a parallel PSZ endpoint.

Avoid exposing exact region, IP, server address, device details or precise last-active time through the friends list. A coarse status such as online/in-game may be sufficient, and should be optional.

The UI should distinguish:
- unknown/offline;
- online but hidden;
- in a party;
- searching for a match;
- in an active match;
- unavailable to join.

Do not expose a join action merely because a friend is in a match. Match privacy, playlist rules, party capacity and admission policy still apply.

## 16. Metrics and operational observability

Monitor aggregate service health, not private social content:

- friend request creation/accept/decline rates;
- duplicate/idempotent mutation rates;
- block enforcement denials;
- invite accept/expiry/revoke rates;
- notification delivery lag and failure;
- search throttling and enumeration signals;
- provider adapter failures and consent-denied outcomes;
- social graph query latency and database contention;
- account deletion/tombstone reconciliation failures.

Avoid logging full friend lists, private handles, message contents (if chat is later added), raw provider tokens or unnecessary device/network identifiers.

## 17. Acceptance test matrix

| Area | Required test |
|---|---|
| Identity | Client cannot impersonate another canonical account |
| Cross-platform | Same linked PSZ account sees the same canonical friends on PC/mobile |
| Provider mapping | Similar display names never create an automatic link |
| Friend requests | Duplicate, crossed and replayed requests resolve deterministically |
| Self-action | Self-friend, self-block and self-invite are rejected |
| Blocks | Both directions of friend requests/invites are consistently denied |
| Existing friendship | Blocking removes/suspends the edge according to policy |
| Privacy | Hidden/unlisted accounts do not leak through search or presence |
| Recently met | Only trusted eligible shared sessions appear |
| Party invite | Expired, revoked, wrong-recipient or stale-revision invite cannot add a member |
| Admission | Social invite cannot bypass official server reservation/admission |
| Provider outage | PSZ-native social state remains available; provider projection is retried safely |
| Consent | EOS/Game Center data is unavailable when consent is missing or revoked |
| Steam Overlay | Join callbacks are treated as intent and revalidated |
| Rate limits | Request/search/invite spam is bounded |
| Deletion | Deleted-account tombstones prevent social relationship resurrection |
| Notifications | Delayed push cannot revive expired state or reveal secrets |
| Concurrency | Simultaneous accept/remove/block operations produce one consistent state |
| Audit | Sensitive changes are traceable without storing credentials or excessive personal data |

## 18. Staged implementation gates

1. **Product decisions:** approve whether PSZ needs native friends at launch; choose friend-code/handle discovery and privacy defaults.
2. **Policy:** define friend-request quotas, recently-met eligibility, block behavior, party invitation rules and whether public-match avoidance is desired.
3. **Backend audit:** map the proposed model to the current canonical account, session, party and match data before creating migrations.
4. **Canonical social service:** implement friend requests, friendship edges, blocks and privacy controls with transactional constraints and tests.
5. **Party integration:** connect invitation creation/acceptance to the party service and Research 015; never bypass match admission.
6. **Client UX:** implement consistent PC/mobile screens, confirmation and error states, accessibility and localization.
7. **Provider prototype:** test Steam Overlay/ISteamFriends on Windows; evaluate EOS Friends only if Epic Account Services is justified; evaluate Game Center only with explicit consent and platform review.
8. **Security/scale review:** run enumeration, spam, concurrency, deletion/restore, block-bypass and notification-leak tests.
9. **Rollout:** launch behind feature flags with metrics and support procedures.

## 19. Decisions intentionally left open

- Whether a PSZ-native friend graph is a launch requirement.
- Friend discovery mechanism: friend code, unique handle, recent players or provider lists.
- Whether display names must be globally unique.
- Request quotas, cooldowns, friend cap and recently-met retention.
- Presence visibility defaults.
- Whether block affects matchmaking pool formation or only direct social interactions.
- Whether Steam/EOS/Game Center friends are imported, linked, or only used for invite convenience.
- Whether any chat/voice feature will exist.
- Whether party invitations can be sent by non-leader party members.
- Whether community-server encounters appear in recently-met lists.
- Push notification provider and retention.
- Exact UE 5.8 provider support and mobile behavior.

No value above should be silently converted into a production setting.

## 20. Implementation status and evidence labels

**Verified from current repository source:** canonical account records and provider identity mappings exist; the current API router exposes authentication, sessions and account-link routes; the inspected source tree has no social graph, friend, block, recent-player or party-invite implementation.

**Verified from official documentation:** Valve documents Steam friend/overlay/lobby invitation APIs; Epic documents EOS Friends and consent requirements; Apple documents permission-filtered Game Center friend access; Epic's UE 5.8 API reference exposes social-related Online Services types and operations.

**Not implemented or tested:** no social schema, endpoint, backend service, UE 5.8 integration, Steam/EOS/Game Center configuration, client UI, notification provider, cross-platform social test or production feature was created or tested.

## 21. Official references

1. Valve, ISteamFriends Interface: https://partner.steamgames.com/doc/api/ISteamFriends
2. Valve, Steam Overlay: https://partner.steamgames.com/doc/features/overlay
3. Valve, Steam Matchmaking & Lobbies: https://partner.steamgames.com/doc/features/multiplayer/matchmaking
4. Epic, EOS Overview — Friends, Presence and Social Overlay: https://dev.epicgames.com/docs/epic-online-services/eos-overview
5. Epic, EOS Friends Interface: https://dev.epicgames.com/docs/epic-online-services/accounts-and-social/eos-friends-interface
6. Apple, Connecting players with their friends in your game: https://developer.apple.com/documentation/gamekit/connecting-players-with-their-friends-in-your-game
7. Apple, Game Center privacy: https://www.apple.com/legal/privacy/data/en/game-center/
8. Epic, Unreal Engine 5.8 Online Services Interface API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineServicesInterface?application_version=5.8
9. Epic, Unreal Engine Online Subsystem Friends Interface: https://dev.epicgames.com/documentation/unreal-engine/online-subsystem-friends-interface-in-unreal-engine
10. Epic, Unreal Engine 5.8 Online Subsystem Presence Interface: https://dev.epicgames.com/documentation/unreal-engine/online-subsystem-presence-interface-in-unreal-engine?application_version=5.8

---

**End of Research 019.**
