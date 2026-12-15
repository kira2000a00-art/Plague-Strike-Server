# Research 029 — Dedicated Server Identity, Registration, Heartbeat and Trust Boundaries

**Project:** Plague-Strike Zombie (PSZ)  
**Status:** source audit and security architecture recommendations only  
**Repository baseline audited:** commit 9efda88167e8d4ed63beb5b6dc6eb51d0455f1e0 (Research 028 head)  
**Engine baseline:** Unreal Engine 5.8 remains fixed.  
**Scope:** official dedicated-server instance identity, provisioning, heartbeat credentials, liveness, lifecycle state, orchestration trust, match allocation boundary, Steam game-server identity and EOS trusted-server credentials.

## 1. Executive summary

The repository already contains a PostgreSQL-backed official dedicated-server registry, introduced by migration 014. It is separate from the community server browser. The implementation generates a 256-bit random heartbeat bearer token, stores only its SHA-256 digest, authenticates heartbeats by token digest, rejects non-increasing sequence numbers under a row lock, bounds reported player count by provisioned capacity, and has a bounded stale-instance sweep.

This is a useful foundation, but it is **not a complete operational server identity system**:

- The registry is not composed into `createPostgresApiRuntime` and is not reachable through the current public API router.
- Provisioning is a trusted code-level method only. There is no authenticated orchestrator HTTP endpoint, workload identity integration or provider provisioning adapter.
- There is no heartbeat HTTP adapter, dedicated-server process integration, UE 5.8 module/plugin integration or production deployment.
- Heartbeat credentials have no implemented rotation/revocation lifecycle or expiry.
- The monotonic sequence is an anti-replay mechanism, but an authenticated compromised server can submit an extremely large valid sequence and prevent the legitimate process from advancing past it.
- Heartbeat-reported status and player count are observations from the process holding the credential; they are not independent proof of actual game state or player population.
- The state machine is represented by an enum and a few guarded transitions, not a complete transition policy.
- The stale sweep is not scheduled automatically and does not cover every lifecycle state.
- Match allocation, health/capacity selection, reservation issuance and dedicated-server registration are not yet an end-to-end integrated flow.

**Conclusion:** keep the registry as the provider-neutral PSZ control-plane record, but do not treat a heartbeat token as proof that a process is an untampered official server. Separate provider/workload identity, instance enrollment, heartbeat liveness, allocator ownership and player admission into explicit trust layers.

## 2. Evidence reviewed

Source and documentation reviewed at the baseline commit:

- `src/dedicated-server-registry.ts`
- `src/dedicated-server-registry.test.ts`
- `migrations/014_dedicated_server_registry.sql`
- `docs/architecture/026-dedicated-server-registry-heartbeat.md`
- `src/postgres-api-runtime.ts`
- `src/api-http-application.ts`
- `src/server.ts`
- `src/reservation-issuer.ts`
- `src/reservation-issue-gateway.ts`
- `src/service-request-auth.ts`
- `src/jose-admission.ts`
- `src/admission.ts`
- `docs/architecture/006-service-to-service-authentication.md`
- `docs/architecture/007-authenticated-reservation-issue-gateway.md`
- `docs/architecture/008-trusted-player-and-match-resolution.md`
- `docs/research/008-steam-eos-identity-and-server-auth.md`
- `docs/research/009-dedicated-server-admission-and-join-ticket-security.md`
- `docs/research/012-dedicated-server-capacity-load-testing-and-autoscaling.md`

This is static source/document/test review. It is not a production deployment inspection, cloud account review, live provider integration test, UE build, network penetration test or proof that a server process is trustworthy.

## 3. Existing registry implementation

### 3.1 Identity and stored fields

Migration 014 creates `server_instances` with:
- UUID `server_instance_id` as the PSZ instance identity;
- unique `provider_server_id`;
- region, build ID, game port and provisioned max player count;
- current player count and lifecycle status;
- monotonic heartbeat sequence;
- last heartbeat timestamp;
- unique SHA-256 heartbeat-token digest;
- created/updated timestamps.

The provider ID and immutable capacity/configuration are supplied at provisioning time. Heartbeat payloads cannot alter provider ID, region, build, port or maximum capacity.

This is a good separation between a PSZ-owned instance ID and the infrastructure provider's resource ID. Neither should be confused with a Steam Game Server ID, public IP address, match ID or player identity.

### 3.2 Credential generation and storage

`provision()` generates 32 random bytes, encodes them as base64url with the `pszsrv_` prefix, and stores only a SHA-256 digest. The raw token is returned once.

The token has 256 bits of random input. The format is checked before use. Storing a digest rather than the raw bearer credential limits exposure from a read-only database leak.

However, SHA-256 storage does not provide expiry, revocation, rotation, credential ownership proof or protection after the raw token is stolen from a running process, environment, orchestration API or log. Those are separate lifecycle controls.

### 3.3 Heartbeat processing

The heartbeat transaction:
1. validates token format and payload types;
2. opens a PostgreSQL transaction;
3. finds the instance by token digest and locks its row with `FOR UPDATE`;
4. rejects missing/terminated instances;
5. rejects sequence values not greater than the stored sequence;
6. rejects player counts above provisioned capacity;
7. writes status, current player count, sequence and database heartbeat time;
8. commits the result.

The row lock and database sequence comparison provide a cross-instance replay barrier. The heartbeat uses database time rather than trusting a timestamp supplied by the game process.

### 3.4 Stale detection

`markStale()` validates a threshold between 5 and 3600 seconds and a batch limit between 1 and 10,000. It uses database time and `FOR UPDATE SKIP LOCKED`, marks selected stale rows offline, and retains records.

The stale sweep is a callable method, not a scheduled worker. The inspected API runtime does not compose the registry or schedule this method.

## 4. Critical finding: heartbeat sequence poisoning

The heartbeat sequence must be a non-negative JavaScript safe integer. This prevents imprecise values, but the accepted maximum is still `Number.MAX_SAFE_INTEGER`.

An actor holding a valid heartbeat token can send a heartbeat with a sequence near that maximum. The registry will accept it if it is greater than the stored value. A legitimate server process that continues incrementing from its previous sequence will then be unable to produce a greater safe integer. Its future heartbeats will be rejected as replay.

This is a denial-of-service vector after credential compromise, not an unauthenticated remote exploit. It also means that monotonic sequence alone is not a complete credential compromise recovery design.

Required mitigation:
- rotate/revoke a compromised instance credential without destroying the instance record;
- issue a new credential generation and reset/replace the sequence domain atomically;
- bind every heartbeat to the active credential generation;
- alert on implausible sequence jumps and repeated replay responses;
- do not let the server process select or reset its own sequence baseline;
- consider a bounded sequence window or server-issued challenge/lease design, with replay guarantees specified across API replicas.

A simple reset endpoint exposed to the same compromised bearer token would not solve the problem. Credential replacement must be authorized by the trusted control plane.

## 5. State-machine and heartbeat semantics

### 5.1 Current behavior

Statuses include provisioning, starting, ready, allocated, in_match, draining, unhealthy, offline and terminated.

The current heartbeat handler preserves allocator-owned `allocated` and `in_match` when the process reports `starting` or `ready`. It permits the process to report `draining` or `unhealthy`, which replaces the current state. It also accepts heartbeats for any non-terminated row, including an offline row, so a later heartbeat can move it back to ready.

The stale sweep currently covers starting, ready, allocated and in_match. It does not sweep provisioning, draining or unhealthy rows.

### 5.2 Risks and missing policy

The code does not define a complete transition matrix. In particular:
- a heartbeat can change an allocated/in-match row to draining or unhealthy;
- a heartbeat can revive an offline row;
- no heartbeat can mark the instance terminated, which is appropriate for separating process observation from control-plane termination, but the authorized termination operation is not yet implemented in this registry;
- no lease/fencing token prevents a replaced process from continuing to heartbeat if it still has a valid credential;
- no explicit allocator-owned status version or compare-and-swap lifecycle version is present.

Recommended ownership:
- **Control plane/orchestrator:** provisioning, instance identity, credential generation/revocation, termination and replacement.
- **Game process:** process liveness, startup readiness, graceful draining request, local health observation and player count telemetry.
- **Match allocator:** ready-to-allocated, allocated-to-in-match and match-release transitions.
- **Reconciler:** stale/offline determination, orphan detection and provider-vs-database reconciliation.

Define a transition matrix and enforce it atomically in database operations. Do not let heartbeat status overwrite allocator-owned match state. A heartbeat should update liveness/observations independently from authoritative allocation state, or use a narrow status contract that cannot mutate allocator-owned lifecycle columns.

## 6. Registration and orchestration trust boundary

### Existing design

Architecture 026 explicitly states that only trusted backend/orchestration code may call `provision()`. The raw heartbeat token must be delivered to the server process through a protected secret channel and never placed in a public game client, community server browser, source repository or logs.

The method validates provider ID, region, build ID, game port and max players. The database enforces uniqueness of provider server ID.

### Missing integration

The current registry is not composed into `createPostgresApiRuntime`, and the unified API router exposes only authentication/session/account-link and health routes. There is no registry HTTP route or control-plane service in the inspected runtime. There is also no provider adapter that starts, stops or discovers server processes.

Do not add an unauthenticated `POST /servers/register` endpoint. A registration API must authenticate a workload/orchestrator identity and authorize provisioning for the exact provider account, region, build and fleet. It must not trust arbitrary client-supplied provider IDs or capacity claims.

Recommended enrollment flow:
1. Trusted scheduler asks the selected provider to create a server resource.
2. Provider returns a provider-owned resource identity and verified deployment metadata.
3. PSZ control plane validates the provider account, region, image/build release and allowed capacity profile.
4. PSZ creates a server-instance record and a new credential generation.
5. Credential is delivered directly to the intended instance through a provider secret/bootstrap channel or short-lived workload identity exchange.
6. Process proves possession and binds to the instance using a one-time enrollment challenge.
7. Registry marks the instance as starting only after enrollment is complete.
8. Process begins heartbeat only after the official server runtime and required security components initialize.

A provider resource ID is an identifier, not cryptographic proof by itself. It must be authenticated by the provider API/workload identity or trusted orchestration process.

## 7. Credential lifecycle requirements

A production server identity system needs:
- per-instance credentials, not one shared fleet secret;
- high-entropy opaque credential or short-lived signed workload identity;
- secret delivery that does not expose credentials in client builds, command-line arguments, public metadata or logs;
- storage of a verifier/digest where possible;
- credential generation/version and creation timestamp;
- expiry or explicit rotation policy;
- immediate revocation and replacement after compromise;
- overlap policy only where safe and bounded;
- audit record for issue, rotate, revoke, failed authentication and termination;
- secure handling of backup/restore so revoked credentials do not silently become active again;
- no credential value in heartbeat responses or public directory output.

Do not use the Steam Publisher Web API key, EOS trusted-server client secret, admission signing private key or service-to-service HMAC key as the heartbeat token. Each credential must have one purpose and narrowly scoped authority.

## 8. Workload identity and provider trust

### Provider-neutral PSZ requirement

The PSZ backend needs to know that a heartbeat came from the particular server instance it provisioned, not merely from a process that copied a bearer token. The first implementation may use a unique per-instance secret, but the architecture should allow stronger provider workload identity or attestation later.

Possible provider mechanisms are provider-specific and must be verified against the chosen hosting product before selection. Do not assume a cloud VM identity token is available inside every game-server hosting product.

### EOS

Epic's client-policy documentation distinguishes user clients from trusted servers. A trusted-server client policy can grant access to privileged EOS operations. Epic explicitly warns not to use a trusted-server client ID/secret in a public game build. The PSZ server process must keep these credentials server-side and use a separate least-privilege policy.

EOS trusted-server identity is not a replacement for PSZ's own instance registry. It identifies an EOS client/policy context, not automatically the PSZ provider resource, exact server instance, current match allocation or heartbeat lease.

### Steam

Steam's `ISteamGameServer` API provides dedicated game-server login and server-side player authentication operations. Valve documents `BeginAuthSession` as validating a player's auth ticket, with identity confirmation arriving through `ValidateAuthTicketResponse_t`; the server must end the auth session when the player leaves.

Steam server login/heartbeat and PSZ registry heartbeat serve different purposes:
- Steam communicates game-server status to Steam's master-server ecosystem.
- PSZ heartbeat updates the PSZ-owned official server registry.
- PSZ allocation state determines whether the instance may receive a match.
- PSZ admission verifies a player is authorized for that exact match and server.

Do not treat a Steam Game Server ID, Steam login success or Steam master-server listing as proof that the PSZ instance is currently authorized to receive PSZ matches.

## 9. Match allocation and capacity trust

The current admission architecture correctly requires a trusted allocator to supply the match and server allocation; clients cannot choose the match or server instance in reservation issuance. Architecture 008 also notes that the allocator must validate server health/capacity and atomically select a server before writing an allocation.

The registry provides some inputs for this decision: region, build, max players, current players, status and last heartbeat. However, a heartbeat-reported player count is not an independently verified occupancy counter. A compromised or buggy process can under-report or over-report within the provisioned maximum.

Before allocation, the allocator should verify:
- instance is registered, enrolled and not revoked/terminated;
- heartbeat is recent under a measured policy;
- build and protocol are compatible with the match;
- server is in an allocator-eligible state;
- current allocation lease/fencing generation is current;
- capacity reservation is atomic and accounts for pending reservations, not only current players;
- no duplicate active allocation exists;
- provider resource has not been terminated or replaced;
- control plane has not marked the instance unhealthy/draining.

The allocator must reserve slots transactionally. A simple read of `max_players - current_players` followed by a separate write is vulnerable to concurrent over-allocation.

## 10. Availability, stale handling and reconciliation

A heartbeat interval and stale threshold have not been selected by production measurements. The stale method accepts a threshold but does not schedule itself.

Before launch:
- choose heartbeat interval, timeout and stale threshold from measured network jitter, packet loss, process pause and provider behavior;
- use bounded jitter to avoid synchronized heartbeat bursts;
- use retry backoff and request deadlines;
- alert on missed heartbeat, sequence replay, authentication failures and state mismatch;
- make the stale sweep idempotent and continuously scheduled;
- reconcile provider inventory against PSZ registry records;
- distinguish temporary network loss from provider termination;
- define what happens to a match if a server becomes offline;
- fence the old process before a replacement can accept players;
- preserve audit history while enforcing an approved retention policy.

Do not automatically return an offline server to allocator-ready merely because a heartbeat resumes. Reconciliation should confirm the same provider resource, credential generation, build and match/allocation state first.

## 11. Threat model

| Threat | Current control | Remaining requirement |
|---|---|---|
| Random unauthenticated heartbeat | 256-bit token format and digest lookup | HTTP adapter, TLS, network policy, rate limiting and alerting are not integrated |
| Database read exposes raw heartbeat secret | Only SHA-256 digest stored | Protect token delivery, process memory, environment, logs and backups |
| Captured/replayed heartbeat | Monotonic sequence under row lock | Credential revocation; sequence poisoning defense; transport security |
| Compromised server process | Per-instance bearer credential | Least privilege, isolate process, revoke/replace, provider workload identity |
| Fake server registration | Provisioning is trusted code-only | Authenticated orchestrator identity and provider-side resource verification |
| Stale server remains match-eligible | Callable stale sweep | Scheduled worker, threshold policy, alerting and allocator gate |
| Server lies about player count | Count bounded by max capacity | Treat as telemetry; transactional slot reservations and independent reconciliation |
| Old process continues after replacement | No complete fencing lifecycle shown | Monotonic generation/fencing token checked on every control-plane operation |
| Server changes its own build/region/capacity | Heartbeat cannot modify provisioned fields | Signed release metadata and control-plane-only update policy |
| EOS trusted-server secret leaks | Documentation requires server-only secret | Dedicated least-privilege EOS client policy and rotation |
| Steam server identity confused with PSZ identity | Existing docs separate admission and provider identity | Keep Steam, PSZ instance, provider resource and match IDs distinct |

## 12. Recommended target contract

The next implementation should separate the following objects:

### Server instance
- PSZ `server_instance_id`;
- provider and provider resource ID;
- region, deployment/build ID, protocol version;
- game/query endpoint metadata, if required;
- provisioned capacity profile;
- lifecycle state and authoritative state version;
- created, enrolled, last-seen and terminated timestamps.

### Credential generation
- instance ID;
- credential generation ID;
- credential verifier/digest;
- created, expires, revoked timestamps;
- issuing control-plane principal;
- delivery/enrollment audit record.

### Heartbeat observation
- instance ID and active credential generation;
- monotonic sequence or challenge/lease ID;
- observed process state;
- observed player count;
- build/protocol identity;
- server-generated observation time only for diagnostics; backend database time remains authoritative for last receipt;
- optional health component summary with strict schema and bounds.

### Allocation lease
- instance ID;
- match ID and allocation request ID;
- reserved slots;
- allocator-owned fencing generation;
- lease expiry and renewal;
- transition/audit timestamps.

The heartbeat endpoint must not accept provider ID, region, build, port, capacity, match ID, allocation ID, player account IDs or any privileged state transition from the server payload.

## 13. Prioritized implementation plan

1. **Close heartbeat sequence poisoning:** implement control-plane credential generations, rotation/revocation and recovery tests before exposing heartbeat to real servers.
2. **Separate liveness from allocation state:** add an explicit transition policy and ensure heartbeat cannot mutate allocator-owned match state.
3. **Build authenticated enrollment:** provider/orchestrator workload identity, one-time enrollment challenge, per-instance credential delivery and audit.
4. **Integrate heartbeat endpoint:** strict method/path/schema/body/timeouts, TLS-only, rate/concurrency limits, private network policy where feasible; do not expose provisioning through the same player-facing route.
5. **Integrate registry into runtime and worker:** explicit migration dependency, scheduled stale sweeper, reconciliation, alerts and graceful shutdown.
6. **Implement transactional allocator capacity reservations:** reserve slots and fencing token atomically; reconcile heartbeat telemetry against allocation state.
7. **Integrate UE 5.8 dedicated-server process:** initialize official identity, enroll, heartbeat, drain, reconnect, revoke and shut down safely; test packaged Windows/Linux server targets as applicable.
8. **Add provider adapters:** select hosting provider only after comparing its workload identity, metadata verification, process lifecycle and secret-delivery capabilities. Do not select a provider based on this research alone.
9. **Security testing:** credential theft/replay/rotation, sequence poisoning, old-process fencing, forged provider metadata, multi-instance race tests, stale recovery, network loss, DB outage and provider outage.
10. **External assessment:** test the real deployed control-plane and server network boundary before public matchmaking launch.

## 14. Verification ledger

| Item | Status |
|---|---|
| PostgreSQL official server registry | Source inspected |
| Unique provider resource ID and PSZ instance UUID | Migration inspected |
| Random per-instance heartbeat credential | Source inspected |
| Only credential digest stored | Source inspected |
| Monotonic sequence replay rejection | Source inspected |
| Capacity bound on reported player count | Source inspected |
| Bounded stale sweep | Source inspected |
| Stale worker scheduling | Not present in inspected runtime |
| Heartbeat HTTP route | Not present in inspected API router |
| Registry composed into API runtime | Not present in inspected runtime |
| Authenticated orchestration provisioning endpoint | Not implemented |
| Credential rotation/revocation/generation | Not implemented in registry |
| Sequence poisoning mitigation | Not implemented |
| Provider workload identity / resource attestation | Not integrated |
| Transactional match capacity reservation | Not established by this registry audit |
| UE 5.8 dedicated-server integration | Not implemented/tested |
| Production hosting, monitoring and alerting | Not configured |
| Live provider or network security test | Not performed |

## 15. Sources

1. Valve, ISteamGameServer API: https://partner.steamgames.com/doc/api/isteamgameserver
   - Documents dedicated game-server login, player auth-session validation, auth-session lifecycle and Steam master-server heartbeat controls.
2. Epic Online Services, Manage Your Clients and Client Policies: https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/client-and-client-policy/client-policy-guide
   - Explains user vs trusted-server clients and warns against placing trusted-server credentials in public game builds.
3. Epic Online Services, Anti-Cheat Interfaces / Game Network Architecture: https://dev.epicgames.com/docs/epic-online-services/trust-and-safety/anti-cheat-interfaces/anti-cheat-interfaces
   - Describes the TrustedServer policy for official dedicated-server anti-cheat server operations and its restricted use.

Provider-specific identity and secret-delivery features must be rechecked against the actual selected hosting product before implementation.

---

**Verification label:** source-inspected / research-only. No production server process, heartbeat endpoint, credential rotation, orchestrator, provider integration, scheduler, UE module, cloud resource, firewall rule, or live security test was created or executed by this document.
