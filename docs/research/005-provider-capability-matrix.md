# Research 005 — Provider capability boundaries and ownership matrix

**Date:** 2026-12-15  
**Purpose:** prevent Plague-Strike Zombie from rebuilding platform services that providers already offer, while avoiding dependencies on features they do not actually provide.

## Architecture rule

Every capability is assigned to one of three owners:
1. **Provider-owned:** use Steam/EOS/platform API; do not build a duplicate unless a real gap requires it.
2. **Game backend-owned:** our trusted backend makes game-specific decisions and stores authoritative game records.
3. **Dedicated game server-owned:** authoritative real-time gameplay simulation and validation.

A provider service is not automatically a game backend, a dedicated game server, a database, or a global matchmaker. Do not infer one capability from another.

## Capability matrix (official documentation checked 2026-12-15)

| Capability | Steamworks / Valve | Epic Online Services | Plague-Strike ownership |
|---|---|---|---|
| Platform identity | Steam ID; session tickets; web API auth; browser OpenID | EOS Auth / Connect; platform-agnostic service identity | Backend verifies provider credentials and maps external IDs to our internal player identity |
| PC ownership check | Steam Web API ownership checks | Not a Steam entitlement replacement | Backend / platform-specific purchase verification |
| Friends / invites | Steam Friends, overlay, lobbies | Friends, presence, social overlay (Epic Account Services requirements apply) | Integrate native provider UI where appropriate; no duplicate friends graph initially |
| Lobby / party | Steam lobbies, metadata, invites | EOS Lobbies | Use for pre-match party where it fits; not the dedicated match authority |
| Dedicated-server match sessions | Steam Game Servers API and server browser | EOS Sessions; Epic docs say dedicated servers must use Sessions, not Lobbies | Match coordinator allocates server and authorizes connection |
| Community dedicated-server browser | Steam unified server browser and query APIs | No direct replacement for Steam's community server browser established by this research | Steam client uses Steam browser; mobile uses our backend directory/proxy |
| Dedicated-server hosting | Steam provides APIs and discovery; developer or community hosts actual machines | EOS does not provide game-server compute hosting | Community or third-party hosting; no developer-owned always-on fleet assumed |
| Network relay / DDoS shielding | Steam Datagram Relay (SDR), with eligibility and cross-platform conditions | EOS P2P relay connectivity, not a substitute for our dedicated server fleet | Evaluate SDR for Steam release and cross-platform partner eligibility; preserve a transport fallback |
| Real-time game simulation | Not provided by Steamworks | Not provided by EOS Sessions/Lobbies | Unreal Dedicated Server, server authoritative |
| Cross-platform services | Steam features are Steam-centric; SDR may be made available to non-Steam clients only under Valve conditions/approval | EOS services are platform-agnostic across supported platforms | EOS may provide selected shared services; native Steam integration remains PC-specific |
| Voice | Steam voice capabilities/APIs | EOS Voice Chat / RTC | Evaluate EOS Voice for cross-platform; otherwise provider-native voice by platform |
| Achievements / stats / leaderboards | Steam Stats & Achievements | EOS Stats & Achievements / Leaderboards | Prefer provider services where cross-platform requirements allow; define canonical game record and sync rules |
| Cloud player data | Steam Cloud is user file sync, not our transactional game database | EOS Player Data Storage / Title Storage | Do not use file sync as authoritative competitive state; backend owns ranked/progression records |
| Reports / sanctions | Steam community moderation / VAC-related signals; not our universal sanction system | EOS Player Reports and Sanctions | Our backend owns global game bans and appeal records; community server owners own local server bans |
| Anti-cheat | Steam provides authentication/ownership and VAC-related interfaces/signals; not a complete server-side validation system | EOS Easy Anti-Cheat | EAC is a possible PC layer only; server validation and telemetry apply on all platforms |
| Analytics | Steam has platform reporting and partner tooling | EOS Game Analytics | Choose minimal analytics; avoid collecting unnecessary personal data |
| Payments / commerce | Steam microtransactions / inventory features under Steamworks rules | EOS does not replace Steam checkout | Platform-specific storefront/payment rules; backend validates granted entitlements |

## Verified provider facts and important boundaries

### Steamworks

Official sources:
- Game Servers: https://partner.steamgames.com/doc/features/multiplayer/game_servers
- Matchmaking & Lobbies: https://partner.steamgames.com/doc/features/multiplayer/matchmaking
- User Authentication and Ownership: https://partner.steamgames.com/doc/features/auth
- Steam Datagram Relay: https://partner.steamgames.com/doc/features/multiplayer/steamdatagramrelay
- Steamworks Features: https://partner.steamgames.com/doc/features

Verified:
- Steam Game Servers API supports dedicated game servers and the Steam server browser. Valve explicitly describes community-hosted dedicated servers as a supported model.
- Steam lobby service supports create/search/join, metadata, invitations and friend-related flows. A lobby is not the dedicated authoritative game simulation.
- Steam session tickets can authenticate users to game servers and backend services. Steam OpenID can identify a Steam account in a browser; backend must validate the OpenID response and bind the resulting SteamID safely.
- Steam SDR carries game traffic through Valve's relay network, conceals endpoint IPs and authenticates/encrypts/rate-limits traffic. It supports dedicated servers and P2P.
- SDR is available to games distributed on Steam. Cross-platform/non-Steam access is conditional: game must ship on Steam, keep up with security updates, have a matchmaking/game-coordinator service, and Valve says availability to non-Steam players is not guaranteed and may require contacting Valve for SDK/terms. Do not assume mobile SDR access is automatically granted.
- Steam provides platform services such as achievements, stats, inventory, microtransactions, cloud file sync, server query and friends. Each API has its own integration and policy requirements.

Not provided by Steamworks:
- No general-purpose fleet of dedicated game servers that Valve automatically rents and runs for our game.
- No guarantee that Steam lobbies are a server-authoritative matchmaking coordinator for our game modes.
- No replacement for our global sanction database, custom ranked rules, anti-cheat validation logic or authoritative Unreal simulation.
- Steam Cloud is not a transactional competitive progression database.
- Steam OpenID alone does not prove mobile game ownership or provide an all-platform game account.

### Epic Online Services

Official sources:
- EOS overview: https://dev.epicgames.com/docs/epic-online-services/eos-overview
- EOS FAQ: https://onlineservices.epicgames.com/faq
- Lobbies and Sessions: https://dev.epicgames.com/docs/epic-online-services/multiplayer/lobbies-and-sessions/lobbies-and-sessions-introduction
- Anti-Cheat checklist: https://dev.epicgames.com/docs/epic-online-services/trust-and-safety/anti-cheat-interfaces/anti-cheat-integration-check-list
- Crossplay: https://dev.epicgames.com/docs/epic-online-services/accounts-and-social/crossplay/crossplay-introduction

Verified:
- Epic describes EOS game services as free to use without royalty or hosting fees. This does not mean the game server compute, our backend, databases, bandwidth, monitoring, support or third-party infrastructure are free.
- EOS is modular: services can be selected independently.
- EOS offers authentication/Connect, lobbies, sessions, P2P, voice, player reports, sanctions, stats, achievements, leaderboards, player data/title storage and analytics.
- EOS services are designed to be platform-agnostic across supported platforms. Each service still has platform-specific SDK, policy and integration requirements.
- Epic documentation says dedicated servers must use EOS Sessions; Lobbies are not supported for dedicated-server use.
- EOS Sessions/Lobbies are coordination services; they do not host our Unreal Dedicated Server processes or provide our authoritative game simulation.
- EAC does not support Android or iOS. EAC also has other platform limitations and requires separate integration and packaging.

Not provided by EOS:
- No general-purpose dedicated-server compute hosting for our game.
- No automatic replacement for the game-specific matchmaker, authoritative gameplay server, custom server browser, server fleet orchestration or global game database.
- EAC is not a mobile anti-cheat solution.
- EOS account identity does not automatically mean Steam identity or Steam ownership; linking must be designed and verified.

## Proposed provider split (planning, not implemented)

### Windows / Steam
- Steamworks: Steam identity, ownership verification, friends/invites, Steam overlay, achievements/stats where suitable, community server discovery, Steam server authentication.
- Evaluate Steam SDR as an optional PC transport/relay path after validating UE 5.8 integration and operating conditions.
- EOS: only selected cross-platform services that add value and do not conflict with Steam user experience.
- Our backend: internal player identity mapping, global sanctions, match allocation, server directory API for mobile, trusted configuration and administrative services.
- Unreal Dedicated Server: authoritative match simulation.

### Android / iOS
- EOS Connect or another approved provider identity path; Steam browser OpenID may be considered only as a linking/login mechanism, not assumed to be a complete mobile account/ownership system.
- Our backend: verify tokens, map identity, enforce global sanctions, allocate matches, return authorized server connection data.
- Unreal Dedicated Server: same authoritative gameplay rules as PC.
- Network transport: standard IP/UDP baseline until a relay provider confirms cross-platform eligibility and UE 5.8 support.
- No EAC dependency.

## Cost and operational rule

Do not call a service "free" without naming its scope. Separate:
- provider API/license fees;
- dedicated-server compute and bandwidth;
- backend hosting and database;
- relay/egress costs or provider eligibility;
- support/operations and security patching.

The project goal is to avoid a developer-owned, always-on dedicated-server bill. That does not eliminate costs for a central matchmaker/backend or optional relay services. The architecture must support community-hosted dedicated servers and on-demand third-party hosting without forcing the developer to pay for every community server.

## Decisions still requiring evidence or later tests

- Steam SDR eligibility and SDK availability for non-Steam Android/iOS clients; contact Valve and obtain written confirmation before relying on it.
- Steam server browser availability on mobile: our planned mobile directory is a separate backend feature, not an assumption that Steam's desktop browser runs on mobile.
- UE 5.8 integration and packaging for each Steam/EOS SDK/plugin and target platform.
- EOS Connect + Steam identity linking UX and account recovery rules.
- Whether EOS Sessions or our own backend coordinator should be the authoritative match allocation layer; avoid duplicate matchmakers.
- Exact provider fees, quotas, regional availability, rate limits, privacy terms and data retention at launch; re-check current terms before production.
- Community server authentication, server ownership, anti-spoofing, local/global ban precedence and server trust model.

## Status

This document is a provider capability register and architecture proposal. It is not evidence of integration, product approval, production availability, or tested behavior in UE 5.8. Every provider feature must pass a later integration and platform test before being marked implemented.
