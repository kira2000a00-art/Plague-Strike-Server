# Research 016 — Player Session Lifecycle, Presence, Reconnect and Match Continuity

**Status:** Research/design only.  
**Engine baseline:** Unreal Engine 5.8; do not change engine version as part of this research.  
**Product topology:** Windows PC, Android and iOS clients; official matches run on server-authoritative Dedicated Servers. No player-hosted, listen-server or P2P fallback.  
**Relationship to prior research:** Complements Research 011 (network quality), 012 (server capacity), 013 (incident recovery), 014 (resource/spend controls), and 015 (matchmaking and roster formation).

## 1. Purpose and scope

This document defines the lifecycle of a player's presence and participation in PSZ from authentication through party/queue, match admission, active play, temporary disconnection, reconnect, match completion and final cleanup.

The central distinction is that **account presence, party membership, matchmaking ticket, platform session, network connection and authoritative match participation are different states**. They must not be represented by one boolean such as `isOnline`.

This is a design proposal, not an implementation report. The repository has not been shown to contain the complete PSZ lifecycle described here. No UE 5.8 game client/server build, EOS integration, reconnect flow, cross-platform presence integration or live match has been tested by this research.

## 2. Canonical entities and ownership

Recommended conceptual entities:

- **Account:** canonical PSZ identity, authenticated through an approved provider flow.
- **Device/session:** an authenticated application session for one account; subject to token rotation, expiry and revocation.
- **Presence record:** short-lived, derived indication of application state and last meaningful heartbeat. Presence is advisory, not proof that a player is in a match.
- **Party:** social grouping, independent of any single match.
- **Queue ticket:** one request to enter a matchmaking profile, owned by the matchmaking coordinator.
- **Match roster slot:** authoritative reservation of an account in one specific match.
- **Platform session/lobby:** optional provider-managed discovery, invite or presence object. It is not the authoritative PSZ match roster.
- **Server connection:** a live transport connection to a Dedicated Server.
- **Player participation:** server/backend state recording whether the player is joining, active, temporarily disconnected, forfeited, removed or completed in a match.

Each entity has one authoritative owner. The backend owns account/device sessions, party and queue state, match assignment and reconnect grants. The Dedicated Server owns live connection state and gameplay participation within the match. Platform services provide provider-scoped identity, friends/presence/session capabilities according to their documented contracts; they do not override PSZ sanctions or server admission.

## 3. Separate state machines

### 3.1 Application/device session

Suggested states:

`UNAUTHENTICATED → AUTHENTICATING → AUTHENTICATED → REFRESHING → AUTHENTICATED`

Terminal/recovery states: `EXPIRED`, `REVOKED`, `COMPROMISED`, `LOGGED_OUT`.

Requirements:

- Bind every token to the canonical account and a specific session/device record.
- Use short-lived access credentials and a protected refresh mechanism; exact lifetime must be selected through security review.
- Rotate refresh credentials and detect reuse according to the chosen authentication design.
- Logout revokes the current session; account-wide logout/revocation is a separate privileged operation.
- A new login on another device must follow an explicit multi-device policy. Do not silently invalidate a live match connection unless the policy requires it.
- App backgrounding, process suspension or mobile OS termination must not be treated as a confirmed logout.
- Re-authentication must not by itself grant match re-entry; reconnect authorization is a separate check.

### 3.2 Presence

Suggested presence states:

`OFFLINE → ONLINE → IN_PARTY / IN_QUEUE / IN_MATCH`

Transient or derived states: `AWAY`, `RECONNECTING`, `UNKNOWN`.

Presence should be derived from authenticated events and expiring leases/heartbeats, not accepted as an arbitrary client declaration. A missed heartbeat means “not recently observed”; it does not prove that the user intentionally left.

Recommended public-facing states should be coarse. Do not expose exact IP address, device identifiers, detailed network health, private party membership or sanction metadata through presence.

### 3.3 Match participation

Suggested states:

`RESERVED → CONNECTING → ACTIVE → DISCONNECTED_GRACE → RECONNECTING → ACTIVE`

Possible terminal states: `FORFEITED`, `REMOVED`, `COMPLETED`, `ABANDONED_BY_POLICY`.

A transport disconnect moves the player into a bounded grace state; it does not immediately erase the roster slot or declare the match complete. Only the authoritative server/backend transition policy may end participation.

## 4. Lifecycle from login to match completion

1. Client authenticates and receives a canonical PSZ account identity plus session credentials.
2. Backend checks account state, global sanctions, session revocation and required platform-link status.
3. Client establishes presence using a heartbeat/event contract; backend applies an expiry lease.
4. Party operations update party membership with version checks.
5. Queue entry creates the versioned ticket described in Research 015.
6. Match commitment reserves each account and creates match roster slots.
7. Hosting allocator creates/assigns a compatible official Dedicated Server.
8. Backend issues short-lived, match-bound admission grants to assigned accounts.
9. Client connects; server validates grant, account, match, slot, expiry, build/protocol and current sanction/admission state.
10. Server reports authenticated join/leave/heartbeat events to backend using its server identity.
11. Match runs under server authority; client presence updates do not decide combat or match outcomes.
12. On disconnect, server marks the connection lost and starts the approved grace policy.
13. Reconnect uses fresh authentication and a new one-time or replay-protected reconnect grant.
14. Server restores the player to the reserved slot if the match phase and policy still allow it.
15. Match completion is committed idempotently; roster participation and rewards are finalized once.
16. Backend clears reservations, queue/party transient state and provider session artifacts according to retention policy.

## 5. Heartbeats, leases and stale-state reconciliation

Do not use one heartbeat to represent every layer.

Separate signals:

- **Client-to-backend application heartbeat:** app process is responsive enough to report state.
- **Client-to-server transport health:** transport-level connection quality and liveness.
- **Server-to-backend heartbeat:** the match process is alive and reporting its authoritative state.
- **Server player-presence event:** server-observed player connection/disconnection.
- **Provider presence/session events:** external signals, potentially delayed or provider-specific.

A client heartbeat must never be able to mark itself as an active match participant without server confirmation. A provider presence event must not override a server disconnect or PSZ roster state.

Leases need explicit expiry, clock-skew tolerance and renewal rules. Use server/backend time for authoritative deadlines; clients may display countdowns but must not decide whether a reconnect grace period is still valid.

A reconciliation worker should periodically find and resolve:
- expired device sessions;
- stale presence leases;
- queue tickets whose owner session expired;
- match reservations without a valid allocation;
- allocations with no matching roster or server heartbeat;
- server-reported players that do not match the backend roster;
- disconnected slots past their grace deadline;
- completed matches with unfinished result/entitlement processing;
- orphaned provider sessions and stale local session handles.

Reconciliation must be idempotent and auditable. It must not automatically punish users for transient infrastructure failures.

## 6. Disconnect classification

Classify disconnects by evidence and confidence, not by assumption.

Possible categories:
- expected client leave / explicit surrender;
- network timeout or packet path failure;
- application crash or OS termination;
- server process crash or drain;
- region/provider/backend outage;
- authentication/token expiry;
- administrative kick or confirmed sanction;
- unknown cause.

The client may report a reason, but it is untrusted input. The server and infrastructure telemetry provide stronger evidence for transport/process state. Even server-observed timeout does not necessarily prove intentional abandonment.

Consequences must be policy-specific:
- network loss: preserve reconnect eligibility during grace period;
- server/region outage: follow match recovery/void policy, not a player penalty;
- voluntary leave: apply the playlist's published leave/forfeit rule;
- sanction: deny re-entry only after authoritative sanction check;
- unknown: default to non-punitive handling until evidence supports a decision.

## 7. Reconnect authorization protocol

Recommended sequence:

1. Client re-authenticates the canonical account if its access session expired.
2. Client requests reconnect eligibility for a specific match.
3. Backend verifies account identity, match state, roster slot, grace deadline, sanction status, build/protocol compatibility and server allocation health.
4. Backend issues a short-lived reconnect grant bound to account ID, match ID, roster slot, server allocation ID, grant ID, expiry and protocol/build constraints.
5. Client connects to the assigned server and presents the grant through the agreed secure admission channel.
6. Server validates the grant with backend or a cryptographically verifiable short-lived mechanism, checks that it is unused/current and matches the reserved slot.
7. Server atomically consumes/records the grant and restores the player's participation.
8. Server reports successful reconnect; backend transitions the roster state.
9. If any step fails, the player receives a clear reason and the match follows its existing slot/forfeit policy.

The reconnect grant is not a reusable bearer token. Bind it to one account and one match slot; protect against replay, concurrent use, stale grants and cross-match reuse. Do not put long-lived secrets or raw provider access tokens in connection URLs or logs.

A backend “eligible” response is not final admission. The Dedicated Server must independently enforce admission.

## 8. Restoring gameplay state

Do not restore arbitrary client memory or trust a client snapshot.

The Dedicated Server remains authoritative for:
- current match phase and round;
- team/faction and role;
- health, armor and status effects;
- inventory and ammunition;
- objective ownership/progress;
- spawn eligibility and location;
- cooldowns and temporary gameplay state;
- score, economy and match result.

On reconnect, the server should reconstruct the player's replicated state from its authoritative match state. If a server process crashed and cannot recover a trusted match snapshot, do not fabricate continuity from client state. Apply the predeclared match recovery policy (e.g. recover from a validated checkpoint if implemented, otherwise void/restart/complete according to mode rules).

The exact snapshot/checkpoint system is not selected. This document does not claim UE replication state can be transparently resumed across a server process restart.

## 9. Multiple devices and simultaneous connections

Define an explicit policy for an account that authenticates on a second device while already active in a match.

Options to evaluate:
- allow multiple authenticated app sessions but only one active gameplay connection;
- permit a controlled device handoff that disconnects the old client and preserves the same roster slot;
- deny a second gameplay connection while the first is active.

Regardless of policy:
- one account occupies one roster slot;
- two devices cannot control one player simultaneously;
- reconnect grants are single-use or concurrency-safe;
- device switching does not bypass sanctions, cooldowns or match state;
- account recovery or credential compromise can revoke sessions without allowing an attacker to hijack an existing match slot.

Do not equate device fingerprinting with identity proof. Collect only device/security signals justified by threat model and privacy review.

## 10. Cross-platform identity and provider presence

PSZ canonical account identity must remain independent of Steam/EOS/platform-specific identifiers. Provider IDs are linked credentials/identities, not substitutes for the canonical account.

The selected product direction includes PC, Android and iOS, but the exact provider authentication and presence parity across all platforms remains a prototype/policy gate. Do not promise that Steam presence, invites or login work identically on mobile. Validate each provider SDK, platform policy and UE 5.8 integration.

Presence interoperability must be optional and capability-based:
- publish only the minimal status supported and permitted on each platform;
- avoid requiring a platform presence service for authoritative match participation;
- handle delayed, missing or unavailable provider presence events;
- do not use provider session ownership as a host authority model for official matches;
- never depend on host migration for official Dedicated Server matches.

Epic's EOS Sessions documentation describes owner-managed session lifecycle, local active-session handles, registration/unregistration and explicitly notes that host migration is not supported for EOS Sessions. It also notes that leaving/disconnect notification must be handled by the game. This is why PSZ should not treat an EOS Session as a replacement for its authoritative Dedicated Server match/roster lifecycle.

## 11. Party, queue and match interaction

Party membership and match participation must be decoupled.

- A player disconnecting from the app may remain in the party until an explicit leave or expiry policy applies.
- A party leader disconnect does not transfer match ownership; party leadership and match authority are different concepts.
- Once a party ticket is committed to a match, party changes cannot silently mutate the match roster.
- A player in an active match cannot queue for another official match.
- A player reconnecting to a match must not be inserted into a new queue.
- Match completion releases the match reservation exactly once; party membership may persist.
- A player who returns after match completion sees the result/summary, not a stale reconnect option.

## 12. Match result and reward continuity

Result finalization must be idempotent and separated from transient presence.

- Match result is generated/confirmed by the authoritative server under the result protocol.
- Backend stores one canonical terminal result per match ID and validates server identity, build and roster.
- Duplicate result submissions return the already-committed outcome rather than issuing duplicate rewards.
- Disconnecting players are handled by published participation/forfeit rules; a disconnect must not erase valid prior contribution.
- If a server dies before producing a trustworthy result, use the documented incomplete-match policy; do not infer victory from client reports.
- Rewards/entitlements are committed through idempotent ledger operations keyed by match and reward event.
- Result correction requires an audited administrative workflow; do not silently rewrite history.

## 13. Security and abuse controls

Threats to test:
- stolen/replayed reconnect grant;
- reconnect grant used by another account or match;
- simultaneous reconnect requests from two devices;
- account session revoked while match is active;
- fake client heartbeat intended to retain a slot indefinitely;
- client claims intentional leave or network fault to influence penalty;
- party leader tries to transfer or duplicate a committed roster;
- stale provider presence says player is online after match completion;
- server impersonation or forged server lifecycle events;
- reconnect spam designed to exhaust server/backend resources;
- expired match/allocation reused after server restart;
- sanction applied between reconnect eligibility check and server admission.

Controls:
- server-side authorization and final admission;
- short-lived scoped grants with replay protection;
- idempotency and atomic state transitions;
- bounded reconnect attempts and rate limits;
- server identity and match-bound event authentication;
- strict separation of account/device, party, ticket, roster and connection IDs;
- audit trail for privileged transitions;
- no automatic global sanction based solely on reports or disconnect classification.

## 14. Privacy and retention

Presence and connection telemetry can reveal activity patterns. Keep the data inventory and retention policy aligned with Research 025.

Recommended minimization:
- public presence should be coarse and opt-out/visibility-aware;
- do not expose raw IP addresses, device identifiers or detailed disconnect diagnostics to friends/other players;
- store only the disconnect category and technical evidence needed for reliability, security and appeals;
- restrict access to account/session revocation and reconnect-grant records;
- define retention and deletion behavior for expired tokens, presence events, match participation and security audit logs;
- redact tokens and secrets from all logs and crash reports.

Exact retention periods require a documented privacy/legal decision; none are invented here.

## 15. Metrics and operational dashboards

Track:
- authentication/session refresh failure rate;
- active authenticated sessions and stale-session cleanup count;
- presence lease expiry and reconciliation lag;
- disconnect rate by mode, region, platform cohort and server build;
- reconnect eligibility rate, attempt rate, success rate and time-to-rejoin;
- reconnect failures by reason (expired grant, match ended, sanction, slot unavailable, server unavailable, protocol mismatch);
- duplicate/concurrent reconnect attempts;
- time spent in disconnected-grace state;
- matches affected by server crash/region outage;
- result finalization delay and duplicate result submissions;
- orphaned roster reservations and provider session cleanup lag.

Use bounded-cardinality metric labels. Keep account/match/grant identifiers in access-controlled logs/traces, not metric labels. Avoid storing full tokens or raw network identifiers.

## 16. Acceptance and failure-injection test matrix

Before production, test:

1. Normal login → party → queue → match → completion → logout.
2. App background/foreground with stable network.
3. Mobile OS suspends or terminates app during active match.
4. PC client process crash and restart.
5. Wi-Fi/mobile network switch and temporary packet loss.
6. Client loses backend connectivity while game-server transport remains alive.
7. Client loses game-server transport while backend remains reachable.
8. Backend becomes unavailable during active match.
9. Dedicated Server crashes during active match.
10. Hosting provider/region becomes unavailable.
11. Access token expires during match and is refreshed.
12. Account session is revoked while client is disconnected.
13. Same account reconnects from two devices concurrently.
14. Reconnect grant is replayed, expired, altered or used by another account.
15. Match ends while reconnect request is in flight.
16. Sanction changes between eligibility check and server admission.
17. Server heartbeat stops while clients still show stale presence.
18. Duplicate/misordered server lifecycle events arrive.
19. Result is submitted twice and reward processing is retried.
20. Party leader disconnects before and after match commitment.
21. Player reconnects after grace expiry.
22. Server restarts with no trusted match checkpoint.
23. Provider presence is delayed, unavailable or inconsistent.
24. Reconciliation worker runs twice or overlaps with live transitions.

For every test, record expected state, event ordering, final roster, reservation cleanup, result integrity and whether the player receives a penalty. Infrastructure failures must not silently become player misconduct.

## 17. Decisions intentionally left open

- Whether multiple device sessions may remain authenticated simultaneously.
- Whether active gameplay can be handed off between devices.
- Presence visibility and friend/privacy controls.
- Heartbeat intervals, lease expiry and clock-skew tolerance.
- Reconnect grace period and attempt limits by mode.
- Whether reconnect is allowed after round/phase boundaries.
- Whether server process restart can recover any mode from a trusted checkpoint.
- Incomplete-match policy for server/region/provider failure.
- Provider presence/invite integrations on Android and iOS.
- Retention periods for session and disconnect telemetry.
- Player-facing leave/forfeit policy and any cooldowns.

These are not assigned numeric values without product approval, provider/platform verification and measured UE 5.8 behavior.

## 18. Implementation sequence after UE 5.8 prototype

1. Document canonical account, device session, party, ticket, match roster and connection IDs.
2. Implement backend session revocation/refresh policy and durable state transitions.
3. Implement server-authenticated join/leave/heartbeat events.
4. Implement match-bound admission grants and server-side validation.
5. Implement disconnect grace and reconnect grant flow for one test playlist.
6. Prove replay protection, concurrent-device handling and reconciliation under failure injection.
7. Add result/reward idempotency and orphan cleanup.
8. Validate provider presence and platform-specific behavior separately on Windows, Android and iOS.
9. Add dashboards and privacy-reviewed retention.
10. Expand reconnect/backfill behavior per playlist only after dedicated-server tests pass.

## Official references reviewed

- Epic Online Services — Sessions Interface introduction and lifecycle: https://dev.epicgames.com/docs/epic-online-services/multiplayer/lobbies-and-sessions/sessions-interface/sessions-intro
- Epic Online Services — Session details and registered player information: https://dev.epicgames.com/docs/en-US/game-services/lobbies-and-sessions/sessions/get-information-about-a-session
- Epic Online Services — Modify a Session: https://dev.epicgames.com/docs/epic-online-services/multiplayer/lobbies-and-sessions/sessions-interface/modify-a-session
- Unreal Engine 5.8 — Online Services ISessions: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineServicesInterface/ISessions?application_version=5.8
- Unreal Engine 5.8 — ISessions::GetPresenceSession: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineServicesInterface/ISessions/GetPresenceSession
- Unreal Engine 5.8 — IOnlineSession API and session failure/participant delegates: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineSubsystem/IOnlineSession?application_version=5.8
- Unreal Engine 5.8 — URejoinCheck: https://dev.epicgames.com/documentation/en-us/unreal-engine/API/Plugins/Rejoin/URejoinCheck
- Unreal Engine 5.8 — AGameSession: https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/Engine/AGameSession?application_version=5.8
- Unreal Engine 5.8 — EOnlineSessionState: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineSubsystem/EOnlineSessionState__Type?lang=en-US

**Evidence boundary:** These sources document engine/provider interfaces and lifecycle concepts; they do not establish that a specific EOS/Steam integration, mobile presence flow, seamless reconnect or server-process recovery is implemented in PSZ. No runtime code was changed by this document. No UE build, provider integration, reconnect test or production service was executed.
