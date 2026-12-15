# 026 — Official dedicated-server registry and heartbeat

## Scope

This milestone adds the durable registry for official matchmaking dedicated-server instances. It is separate from the existing community server browser in src/directory.ts, which represents independently operated public servers.

The registry is a control-plane record, not a hosting provider, fleet manager, allocator or game transport. It does not start processes, discover public endpoints, reserve capacity for a match, issue player join tickets, or integrate Unreal Engine.

## Provisioning trust boundary

- Only trusted backend/orchestration code may call PostgresDedicatedServerRegistry.provision.
- Provisioning requires a provider-owned server ID, configured region/build, game port and maximum player capacity.
- The backend generates a random 256-bit heartbeat bearer credential.
- The raw credential is returned once. PostgreSQL stores only its SHA-256 digest.
- The credential belongs in the dedicated-server process secret store/environment, never in a client build, public repository, logs or community browser response.
- Provisioning still has no HTTP route; only trusted orchestration code can call the registry method. The runtime now exposes a heartbeat-only route for already provisioned instances.

## Heartbeat HTTP route

The runtime registers `POST /internal/servers/heartbeat`. It requires `Authorization: Bearer pszsrv_<random-token>`, accepts only JSON containing `sequence`, `status`, and `currentPlayers`, rejects browser Origin headers, and relies on the API's HTTPS-only router. The raw bearer token is SHA-256 hashed by the registry and compared with the stored digest. Responses do not reveal whether another server instance exists.

The bearer token is a high-entropy per-instance credential; store it only in the Dedicated Server secret environment. Rotation/revocation is currently performed by replacing the registry credential through trusted control-plane/database operations; an automated rotation endpoint is not implemented.

## Heartbeat contract

The process reports only:
- strictly increasing per-instance sequence number;
- lifecycle observation: starting, ready, draining or unhealthy;
- current player count.

The server cannot alter its provider identity, region, build, game port or maximum capacity through heartbeat. Player count is bounded by provisioned capacity. A sequence not greater than the last accepted sequence is rejected as replay.

The registry preserves allocator-owned allocated, in_match and draining states when a server sends an ordinary starting or ready heartbeat. An offline server cannot return directly to ready: it must report starting first, then ready. This prevents a stale instance from silently re-entering the allocation pool. It accepts draining and unhealthy so the process can report that it should no longer receive matches.

## Stale-server handling

A bounded sweep marks starting, ready, allocated and in_match instances as offline when their last heartbeat is older than the caller-supplied threshold. It uses database time and FOR UPDATE SKIP LOCKED; it does not delete rows or release match allocations. Recovery/reconciliation is a separate allocator responsibility.

The sweep is not scheduled automatically. The production worker schedule and threshold must be selected with measured heartbeat interval, tolerated packet loss and hosting-provider behavior.

## Lifecycle vocabulary

provisioning → starting → ready → allocated → in_match → draining → terminated

Exceptional states include unhealthy and offline. The PostgreSQL match-allocation store now performs an atomic ready → allocated transition for a specific, already-selected server. It serializes writes on the account and server rows, requires a fresh heartbeat, prevents a second match from using an allocated server, and conservatively counts connected players plus live allocation records against max_players. This is a safe persistence primitive, not a complete server-selection allocator or match lifecycle.

## Database and operations

- Migration: migrations/014_dedicated_server_registry.sql.
- Apply through the existing explicit migration runner: npm run migrate -- plan, then after review npm run migrate -- up.
- API startup does not auto-apply migrations.
- Registry rows are intentionally not included in automatic cleanup. They are operational/audit records and require a separately approved retention policy.
- No production DB, provider credentials, hosting account, scheduler, alerting or UE dedicated-server process is configured.

## Validation status

PostgreSQL integration tests must exercise provisioning, token digest storage, heartbeat acceptance, sequence replay rejection, capacity bounds, allocator-owned state preservation and stale transition. Passing CI will prove the code against the disposable PostgreSQL 16 service only; it will not prove production deployment or Unreal integration.
