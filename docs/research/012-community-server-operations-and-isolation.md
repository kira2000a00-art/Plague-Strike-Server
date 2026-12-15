# Research 012 — Community Dedicated Server Operations, Updates, Mods and Isolation

**Project:** Plague-Strike Zombie (PSZ)  
**Date reviewed:** 15 December 2026  
**Status:** Research/design only. No community-server runtime, installer, updater, agent, mod loader, dashboard or hosting integration is implemented.

## 1. Purpose and scope

Define a safe future operating model for independently hosted PSZ community Dedicated Servers: installation, distribution, updates, compatibility, custom content, backups, monitoring, moderation and isolation from PSZ official infrastructure.

This is not the implementation plan for the first online match. The current `docs/IMPLEMENTATION-PLAN.md` correctly defers the community control plane until the core official match loop works. This document records constraints and acceptance gates so the later feature does not require an unsafe redesign.

## 2. Product boundary: two independent server fleets

PSZ must maintain two separate operational domains:

| Domain | Operator | Purpose | Authority |
|---|---|---|---|
| Official Dedicated Servers | PSZ / contracted hosting provider | Matchmaker-assigned official matches | Official match roster, admission, gameplay, results |
| Community Dedicated Servers | Independent community owner | Public/private community play | Only its own server instance, local configuration and local moderation |

A community server must never be an alternate official match server. It cannot:
- join or impersonate the official allocation/orchestration control plane;
- issue, redeem or validate official player admission grants;
- write official match results, rankings, rewards, currency or inventory;
- grant/revoke global PSZ sanctions or override an official sanction;
- access another community server's records, credentials or controls;
- receive PSZ cloud-provider credentials, database credentials, global signing keys or Steam Publisher Web API keys.

A community-server outage or compromise must not interrupt official matches or expose official infrastructure. A PSZ community-panel outage must not stop an already running community server's local gameplay by default.

## 3. Distribution and installation model

### 3.1 Preferred PC distribution path

Valve documents a dedicated-server distribution path through a separate Steam App ID of type TOOL, dedicated-server redistributables, a server-only depot, and anonymous SteamCMD distribution when the relevant Steamworks settings are enabled. This is a candidate distribution route for PSZ, not yet configured or approved for this project.

Proposed release package:
- Linux x86_64 Dedicated Server executable and required runtime libraries;
- cooked server content only;
- versioned default configuration and schema;
- server launch/validation utility;
- release manifest with PSZ release ID, build ID, gameplay protocol, content schema, platform/architecture and cryptographic digests;
- changelog, supported configuration keys and upgrade notes;
- no UE editor, source project, signing keys, backend secrets, publisher keys or client-only assets unless technically required and explicitly reviewed.

Steam's server tool distribution and the PSZ web panel solve different problems. Steam can distribute versioned server files; the PSZ panel can later verify ownership and display server status. Do not build a second binary distribution/update system before the Steam route is tested.

### 3.2 Installation flow (future)

1. Owner downloads the official server package from the approved distribution channel.
2. Installer or operator extracts it into a dedicated non-privileged directory.
3. Operator sets the listen port, server name, region, map rotation and allowed gameplay settings using a documented configuration schema.
4. Operator opens only the required inbound gameplay/query ports at their own host firewall/provider.
5. Server starts with a unique local instance identity and a server-generated credential where PSZ control-plane registration is enabled.
6. A local health check confirms process start, configuration validity, map load and network bind.
7. If the owner chooses to claim the server in the PSZ panel, the previously designed one-time process claim protocol binds the verified server identity to one PSZ community_server_id.

Do not require a PSZ account, cloud connection or control-plane heartbeat for ordinary local simulation unless a specific feature genuinely requires it. A claimed server may be shown as offline/unreachable when the panel cannot contact it; the panel must not silently seize control of the process.

### 3.3 Installation security

- Run the server under a dedicated OS account with no interactive administrator/root privileges.
- Keep game binaries and configuration read-only to the runtime process where practical; use separate writable directories for logs, temporary files and approved persistent data.
- Do not expose an admin HTTP endpoint, database port, remote shell or arbitrary command channel to the public Internet.
- Do not store owner Steam credentials, PSZ web cookies, publisher API keys or cloud provider credentials on the game server.
- Use explicit firewall rules and document the exact ports/protocols after the actual UE 5.8 + Steam server prototype is tested.
- Validate all config values at startup and reject unknown privileged keys rather than silently accepting them.

## 4. Versioning and compatibility contract

The existing release architecture distinguishes release ID, platform build IDs, server image digest, gameplay protocol, content schema and backend API contract. Community servers must use the same explicit version vocabulary.

Every server release manifest should include:
- PSZ release ID and server build ID;
- UE engine/toolchain identity (pinned UE 5.8);
- OS and architecture;
- source commit and immutable artifact digest;
- gameplay network protocol version;
- content/map schema version;
- configuration schema version;
- minimum/maximum compatible client build and protocol;
- minimum supported PSZ backend/panel API contract, if the server uses those optional services;
- required/optional content package IDs and digests;
- release channel (stable or explicitly authorized test channel).

### 4.1 Fail-closed join compatibility

A server must not admit a client when gameplay protocol compatibility is unknown or explicitly incompatible. Content-only differences may be handled separately only when the game has a tested compatibility rule.

Suggested policy:
- **Protocol mismatch:** reject join with a clear update-required reason.
- **Unsupported server build:** hide from public directory or mark incompatible; do not silently advertise as joinable.
- **Missing required map/content package:** reject join and report the exact package/version requirement.
- **Optional cosmetic package missing:** allow only if the content is genuinely optional and cannot affect gameplay visibility, hitboxes, readability or competitive information.
- **Unknown config schema:** reject startup or require an explicit migration; never guess how to interpret old privileged settings.
- **Backend/panel unavailable:** local community gameplay can continue; optional directory/remote-management features show degraded status.

Official matchmaking has its own stricter server/client admission policy. Community compatibility rules cannot weaken official minimum-build enforcement.

### 4.2 Update and rollback

- Publish immutable versioned server artifacts; never overwrite a running release in place.
- Verify manifest signature and artifact digest before installation.
- Stage the new version beside the current version, validate configuration migration and perform a health/startup check before switching.
- Keep the previous known-good binary/content package for rollback.
- Back up only the state that must survive the upgrade; do not copy executable files or untrusted plugins from the old installation into the new release.
- Use a maintenance/restart notice and graceful shutdown path. A community owner controls the maintenance window for their server.
- A server that cannot validate the new release must remain on the previous known-good version or stop safely; it must not run a partially updated mixture.
- Revoked or compromised builds may be blocked from the public directory and, where technically supported, from joining official services. Community server enforcement must not be misrepresented as a global sanction.

PSZ should initially publish a simple manual update procedure or SteamCMD-managed update path. A custom auto-updater/agent is deferred until the Steam distribution prototype proves a concrete gap.

## 5. Mods, maps and custom content policy

### 5.1 Initial launch: no arbitrary executable mods

For the first release, community configuration should be limited to a typed allowlist of server settings, such as:
- server name/description, region and visibility;
- approved map rotation;
- approved mode selection;
- round length, score limits and player capacity within published bounds;
- approved team/balance settings;
- approved gameplay mutators only when explicitly authored and tested by PSZ.

Do not allow community owners to upload or execute:
- native DLL/shared-library plugins;
- arbitrary server scripts, shell commands or executable files;
- modified game binaries or anti-cheat components;
- arbitrary Blueprint bytecode or cooked packages loaded as trusted gameplay code;
- packages that modify damage, hitboxes, movement validation, weapon behavior, infection rules or official progression.

This is a deliberate security and cross-platform compatibility boundary, not a claim that Unreal Engine can never support modding.

### 5.2 Curated custom maps/content — possible later

A future curated-content program may accept map packages and non-executable assets after:
1. creator identity and rights/licence review;
2. automated archive/type/size scanning;
3. malware and package-structure review;
4. cooking and load tests against the pinned UE 5.8 toolchain;
5. server and client compatibility tests on Windows, Android and iOS where applicable;
6. readability/accessibility and competitive-integrity review;
7. signed content manifest and immutable package digest;
8. moderation, takedown, versioning and revocation process.

Do not assume Steam Workshop support automatically solves Android/iOS delivery. Steam UGC/Workshop is a Steam platform feature; a cross-platform PSZ content catalogue would need its own approved distribution and entitlement design. No cross-platform Workshop availability is claimed.

### 5.3 Content trust rules

- A server owner cannot declare an unreviewed package trusted by changing its filename or metadata.
- Clients must verify package identity and integrity against a trusted manifest, not a server-provided hash alone.
- Server and client must agree on the required map/content package IDs and versions before join.
- Gameplay-affecting content must be server-validated and must not change the official ruleset.
- Official matchmaking must use only PSZ-approved content manifests; community content must never be mounted into an official server process.
- Content revocation must have a defined response: prevent new joins, mark the server/content unsupported, and provide an owner migration path.

## 6. Configuration and operator permissions

Configuration is a versioned typed schema, not arbitrary text execution.

Each setting should define:
- stable key and type;
- default and allowed range/enumeration;
- whether a restart is required;
- whether it is safe for owner, manager or operator role;
- whether it affects gameplay balance or only presentation/administration;
- schema version and migration behavior.

The PSZ panel, if later built, must:
- authorize every request against the claimed community_server_id and current staff membership;
- enforce permission scope on the server, not just hide UI controls;
- use optimistic concurrency/config revision numbers to prevent overwriting a newer change;
- keep an immutable audit record of who changed what, when and from which authorized session;
- support owner/staff removal and credential revocation;
- never expose shell, arbitrary RCON command execution or unrestricted file editing.

A community owner may configure only their own server. The owner cannot change PSZ global policy or official match settings.

## 7. Backups and recovery

Community operators are responsible for the availability and backup of their own independently hosted server unless PSZ later explicitly sells or provides a managed hosting service.

### 7.1 What to back up

For the initial round-based game, likely backup candidates are limited to:
- approved server configuration and map rotation;
- operator-managed allowlist/ban/mute records, if stored locally;
- server-local audit records required for moderation;
- any future explicitly supported persistent community data.

Do not store authoritative global player inventory, currency, official match results or canonical PSZ account data on community servers. Those remain backend-owned.

### 7.2 Backup protections

- Encrypt backups at rest and protect encryption keys separately from the backup archive.
- Restrict access to the owner and explicitly authorized staff.
- Define retention and deletion periods; avoid indefinite raw IP or personal-data retention.
- Test restoration on an isolated host before relying on backups.
- Keep at least one backup separate from the primary server host to reduce single-host failure risk.
- Do not restore executable binaries, plugins or untrusted content from backups into a new release.
- A restored community server must re-authenticate/re-enroll its current process identity; copied credentials must not allow two live processes to impersonate the same server generation.

PSZ should not promise to restore an independently operated server's local data. The public notice must clearly state the responsibility boundary.

## 8. Monitoring and operational health

Separate local server health from PSZ panel connectivity.

### 8.1 Local health

The server should expose or record bounded health signals:
- process running and startup result;
- map loaded and game loop progressing;
- network socket bound;
- current player count and configured capacity;
- server build/protocol/content manifest;
- memory/CPU and tick-time summaries;
- crash/restart count;
- disk space and log-write failures.

Health checks must be bounded and must not block the game thread or expose sensitive player information.

### 8.2 Optional PSZ directory/control-plane health

If the owner claims a server and opts into panel management, the server may send an authenticated, rate-limited heartbeat containing only:
- community_server_id and server process generation;
- release/build/protocol identifiers;
- observed status and bounded capacity/player-count data;
- heartbeat sequence and timestamp;
- approved public metadata.

Do not send full player IP addresses, raw process lists, memory dumps, arbitrary log contents or unrelated host information by default.

A heartbeat timeout means the panel cannot currently verify status; it does not prove the game process is stopped. The local server should continue gameplay if the panel is unavailable.

### 8.3 Alerts

Initial owner-facing alerts should be operational and actionable:
- server process stopped/crashed;
- repeated startup/configuration failure;
- incompatible build or revoked content package;
- disk capacity threshold reached;
- heartbeat lost/restored (if opted in);
- credential nearing expiry/revocation;
- abnormal restart loop.

Avoid exposing infrastructure secrets, internal PSZ service topology or other owners' server data.

## 9. Isolation and abuse-resistance controls

The server package and its operator are untrusted relative to official PSZ infrastructure.

Required boundaries:
- separate credentials, database roles, network segments and signing keys for community, official server and backend services;
- no direct route from community server networks to PostgreSQL or internal orchestration APIs;
- no shared bearer token, HMAC secret or server certificate across multiple community instances;
- one community credential maps to exactly one community_server_id and one active process generation;
- strict request schemas, bounded payloads, rate limits, replay protection and server-side authorization;
- no arbitrary remote command execution, shell, filesystem browsing or executable upload through the PSZ panel;
- server-originated metadata is untrusted and sanitized before display in directory/UI;
- community logs and reports cannot write to global sanction/economy services without a separately authorized player-report workflow;
- community server compromise triggers revocation of that server's credentials only, unless independent evidence shows a broader PSZ credential compromise;
- panel/agent compromise must not grant access to official allocation, admission, global commerce or other community servers.

### 9.1 Abuse cases to test

- owner changes a community_server_id in a request to access another server;
- removed staff member reuses an old panel session or cached credential;
- cloned server directory is started with copied credentials;
- old process continues sending heartbeat after a replacement process starts;
- owner uploads a malicious archive or package disguised as a map;
- oversized/malformed config causes parser crash or resource exhaustion;
- server metadata contains HTML/script/control characters;
- heartbeat replay or sequence rollback attempts to overwrite newer status;
- panel outage or credential revocation accidentally terminates local gameplay;
- a community server attempts to call official match, admission, inventory or sanction APIs;
- a compromised community host attempts lateral movement into the backend/database network.

## 10. Graceful shutdown and match safety

Community servers should support:
1. stop accepting new joins when maintenance begins;
2. notify connected players with a clear reason and estimated restart window where known;
3. finish the current round when safe, or use a documented round-abort policy;
4. persist only approved local state;
5. flush bounded logs/audit records;
6. report stopped status if the optional control plane is reachable;
7. exit within a defined shutdown deadline.

Do not assume Unreal Engine 5.8 handles SIGTERM exactly as required without a source-level prototype. The previous Linux Dedicated Server research explicitly records that signal-to-gameplay shutdown behavior is not implemented or tested.

## 11. Staged delivery plan

**Stage A — first official online match (critical path):**
- no community panel, mod loader, remote agent or community update service;
- complete player admission, server identity, matchmaking/allocation and one packaged UE 5.8 match;
- keep official Dedicated Server build/release pipeline isolated.

**Stage B — community server preview:**
- distribute a server-only package through the reviewed Steam tool/depot route;
- provide manual installation, documented typed config and a local health/log procedure;
- use only approved maps/modes/settings;
- no arbitrary mods, payment, remote shell or PSZ-managed hosting.

**Stage C — claimed community server directory:**
- implement verified owner claim, scoped roles, local sanctions and public metadata overlay;
- use Steam-native server discovery/query where suitable rather than duplicating it;
- add optional minimal heartbeat only if it provides a measured user-facing benefit.

**Stage D — optional management plane:**
- only if real operator needs justify it, implement outbound-only per-server agent, signed typed desired-state updates, config revision/fencing, safe updater and audit;
- no arbitrary command execution or inbound remote administration;
- security review and failure-isolation tests required before enabling.

**Stage E — curated custom content:**
- only after content pipeline, rights review, cross-platform delivery and moderation are ready;
- start with curated maps/assets, not executable mods.

## 12. Acceptance gates before any community preview

1. A clean host can install and start the official server package without the Unreal Editor.
2. Server package contains no client-only files or PSZ/backend secrets.
3. Steam distribution/anonymous SteamCMD installation works for the approved App ID/depot configuration, if Steam is selected.
4. Server manifest and artifact digest verify before launch.
5. Client/server protocol mismatch fails with a clear reason.
6. Config parser rejects invalid, oversized and privileged/unknown keys safely.
7. Owner/staff access is scoped to one claimed server; cross-server IDOR tests fail.
8. A copied credential cannot operate two current server processes simultaneously.
9. Panel/backend outage does not stop local gameplay.
10. Community server cannot reach official allocation, admission, database or global economy APIs.
11. Malicious archive/content upload is rejected or quarantined.
12. Backup restore works on an isolated host and restored server must re-enroll its process identity.
13. Shutdown drains/aborts rounds according to policy and exits within the tested deadline.
14. Crash, restart loop, disk-full and heartbeat-loss behavior are visible without leaking private data.
15. Windows, Android and iOS clients have tested behavior for server version and content compatibility; do not claim cross-platform custom content until all intended clients are verified.

## 13. Evidence and unresolved items

### Verified from official documentation reviewed 15 December 2026

- Valve documents Steam dedicated-server distribution through a separate TOOL App ID, server-only depot, Dedicated Server Redistributables, and anonymous SteamCMD availability when configured and released.
- Valve documents that Steam Game Servers support both publisher-hosted and community-hosted dedicated servers, and provides server-browser/query APIs.
- Epic's UE 5.8 Build Tool target reference distinguishes Game, Client and Server targets; Server excludes client code.
- Epic's Asset Manager documentation describes primary/secondary assets and asset chunking/auditing capabilities. This does not itself provide a safe public mod marketplace or arbitrary mod sandbox.
- Docker's Dockerfile reference includes USER, HEALTHCHECK and STOPSIGNAL primitives. Their presence does not by itself prove a secure container or correct Unreal shutdown behavior.

### Not verified / not implemented

- PSZ UE 5.8 Linux Dedicated Server build and Steamworks server integration;
- Steam TOOL App ID, depot, anonymous SteamCMD install or server query in a live environment;
- PSZ installer, updater, signed server manifest or rollback tool;
- community configuration schema and permission enforcement;
- community panel, CSA agent, heartbeat endpoint or credential rotation;
- custom map/mod ingestion, scanning, signing, delivery or revocation;
- cross-platform custom-content compatibility;
- local backup/restore implementation and tested SIGTERM shutdown;
- production isolation, firewall rules, penetration testing or abuse testing.

### Official references

- Valve, Game Servers: https://partner.steamgames.com/doc/features/multiplayer/game_servers
- Valve, Distributing Your Dedicated Game Server: https://partner.steamgames.com/doc/sdk/uploading/distributing_gs
- Valve, SteamCMD: https://developer.valvesoftware.com/wiki/SteamCMD
- Valve, Steam Workshop / UGC: https://partner.steamgames.com/doc/features/workshop
- Epic, UE 5.8 Build Tool Target Reference: https://dev.epicgames.com/documentation/en-us/unreal-engine/unreal-engine-build-tool-target-reference
- Epic, UE 5.8 Asset Management: https://dev.epicgames.com/documentation/en-us/unreal-engine/asset-management-in-unreal-engine
- Epic, UE packaging: https://dev.epicgames.com/documentation/en-us/unreal-engine/packaging-projects
- Docker, Dockerfile reference: https://docs.docker.com/reference/dockerfile/

**Final status:** architecture recommendations only. No implementation or live validation is claimed. UE 5.8 remains the project's pinned engine version; documentation pages for later engine versions were not treated as proof of UE 5.8 behavior.
