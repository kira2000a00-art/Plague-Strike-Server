# 026 — Official dedicated-server registry and heartbeat

## Scope

This milestone adds the durable registry for official matchmaking dedicated-server instances. It is separate from the existing community server browser in src/directory.ts, which represents independently operated public servers.

The registry is a control-plane record, not a hosting provider, fleet manager, full matchmaking allocator or game transport. It does not start processes, discover public endpoints, reserve capacity for a match, issue player join tickets, or integrate Unreal Engine.

## Provisioning trust boundary

- Only trusted backend/orchestration code may call PostgresDedicatedServerRegistry.provision.
- Provisioning requires a provider-owned server ID, configured region/build, game port and maximum player capacity, plus a stable orchestrator-generated registration request UUID.
- Before the first request, the orchestrator generates and durably retains the registration request UUID and two independent random 256-bit credentials: a heartbeat bearer and an admission workload credential for process generation 1.
- The exact same request ID, immutable server fields and candidate credentials must be reused after a timeout or lost response. PostgreSQL stores only the request UUID and SHA-256 credential digests; it never stores either raw credential.
- A matching retry returns the original server UUID and the same caller-retained credentials. Reusing either the provider server ID or registration request UUID with different fields/credentials is a conflict; it never silently rebinds an existing record.
- The heartbeat credential is exclusively for heartbeat reporting. The admission credential is a separate process-scoped workload identity and must never be reused as the heartbeat credential.
- The credentials belong in the dedicated-server process secret store/environment, never in a client build, public repository, logs or community browser response. The admission credential authenticates only its enrolled process generation; the API stores its digest and exposes the current generation to the admission transaction.
- The optional private orchestrator API exposes POST /internal/servers/register after the hosting provider has created an instance. It records the provider-owned instance; it does not create cloud infrastructure.
- The route is disabled unless the isolated SERVER_ORCHESTRATOR_SERVICE_KEY_ID and SERVER_ORCHESTRATOR_SERVICE_SECRET pair is configured. That principal receives only server lifecycle permissions, separate from matchmaker and Dedicated Server credentials.

## Heartbeat HTTP route

The runtime registers `POST /internal/servers/heartbeat`. It requires both `Authorization: Bearer pszsrv_<random-token>` and `x-psz-process-credential: pszproc_<random-token>`. The JSON body contains `processGeneration`, `sequence`, `status`, and `currentPlayers`. Browser Origin headers are rejected, and the API relies on the HTTPS-only router. The registry hashes both bearer credentials and requires both stored digests to match the same server row. Responses do not reveal whether another server instance exists.

The heartbeat bearer is a high-entropy per-instance credential; store it only in the Dedicated Server secret environment. The separate admission credential is scoped to a monotonically increasing process generation and is required for both admission redemption and heartbeat. Trusted orchestrators can rotate it through `POST /internal/servers/{serverInstanceId}/rotate-admission-credential`; the generation increment and digest replacement are atomic. The previous raw admission credential no longer matches the active digest. The heartbeat credential itself is not changed, but the previous process can no longer heartbeat because the handler requires the current admission credential and generation; a request using the old credential is rejected as unauthenticated (401). Match allocations and admission reservations persist the generation, and grant redemption locks the server row and compares the generation again before consumption.

## Heartbeat contract

The process reports only:
- current `processGeneration` assigned by the trusted orchestrator;
- strictly increasing sequence number within the current process generation;
- lifecycle observation: starting, ready, draining or unhealthy;
- current player count.

The server cannot alter its provider identity, region, build, game port or maximum capacity through heartbeat. Player count is bounded by provisioned capacity. A heartbeat is accepted only when both credential digests match the same registry row and its `processGeneration` equals the current generation in the locked registry row. A request with the current credential but a mismatched generation receives HTTP 409 (`HEARTBEAT_STALE_PROCESS`); a replaced process still holding its old credential is rejected as unauthenticated (401). The generation comparison and heartbeat update run under the same server-row lock used by credential rotation: an in-flight heartbeat can commit before rotation, or it is rejected after rotation. A sequence not greater than the last accepted sequence in the current process generation is rejected as replay. A successful credential rotation resets the sequence to zero while incrementing the process generation, so the replacement process starts at sequence 1. An idempotent rotation retry does not reset a sequence already reported by the replacement process.

The registry preserves allocator-owned allocated, in_match and draining states when a server sends an ordinary starting or ready heartbeat. An offline server cannot return directly to ready: it must report starting first, then ready. This prevents a stale instance from silently re-entering the allocation pool. It accepts draining and unhealthy so the process can report that it should no longer receive matches.

## Stale-server handling

A bounded sweep marks starting, ready, allocated, in_match, draining and unhealthy instances as offline when their last heartbeat is older than SERVER_HEARTBEAT_MAX_AGE_SECONDS (default 30 seconds). Provisioning instances without a heartbeat use the separate SERVER_PROVISIONING_TIMEOUT_SECONDS startup timeout (default 300 seconds) and are evaluated from created_at. It uses database time and FOR UPDATE SKIP LOCKED; it does not delete rows or release match allocations. Crucially, the sweep preserves current_players exactly as last reported: heartbeat expiry is not proof that players disconnected or that the process stopped. The preserved count is stale telemetry, not a fresh liveness assertion, and it conservatively blocks termination while non-zero. A fresh authenticated process heartbeat may update the count, but an offline instance remains non-allocatable until the explicit recovery/restart lifecycle advances it through starting and ready. Recovery/reconciliation is a separate allocator responsibility.

The private orchestrator can trigger POST /internal/servers/sweep-stale; alternatively npm run maintenance -- --dry-run previews stale instances and --apply runs the bounded sweep. The CLI can be invoked by an external scheduler, but no scheduler is configured by this repository. Select the interval and threshold using measured heartbeat interval, tolerated packet loss and hosting-provider behavior.

## Lifecycle vocabulary

provisioning → starting → ready → allocated → in_match → draining/offline → terminated (only after provider confirmation)

Exceptional states include unhealthy and offline. The PostgreSQL match-allocation store now performs an atomic ready → allocated transition for a specific, already-selected server. It serializes writes on the account and server rows, requires a fresh heartbeat, prevents a second match from using an allocated server, and conservatively counts connected players plus live allocation records against max_players. This is a safe persistence primitive, not a complete server-selection allocator or match lifecycle.

## Drain and termination

- POST /internal/servers/{serverInstanceId}/drain changes an instance in provisioning, starting, ready, allocated, in_match or unhealthy state to draining. Offline instances cannot be drained because their process is not known to be reachable. The allocator only selects ready instances, so no new match is assigned. Existing active allocations remain resolvable so players already assigned to the server can complete admission.
- POST /internal/servers/{serverInstanceId}/terminate is accepted only from draining or offline, and only when the registry's last reported player count is zero and there are no unexpired match allocations, reserved admissions, or unresolved matches. A stale heartbeat never resets that count; a non-zero stale count requires a fresh authenticated process report or separate operator reconciliation before termination can be queued. Expired allocations/reservations are transitioned to their expired state in the same transaction.
- Queueing termination immediately revokes the process heartbeat and admission credentials, but preserves the current draining/offline lifecycle status. This prevents further process activity through the registry without falsely asserting that the process has stopped.
- Only a lease-fenced provider worker completion with a validated authoritative `terminated` or `already_absent` confirmation records the operation receipt and changes the registry status to `terminated` in the same PostgreSQL transaction. A pending, retrying or dead-letter provider operation leaves the server draining/offline; a timeout or accepted deletion request is not stop evidence.
- The provider operation outbox uses SKIP LOCKED claims, expiring leases, bounded exponential retry, safe error codes and a dead-letter state. Operators can explicitly requeue dead letters after inspecting the provider resource.
- No provider SDK or worker supervisor is selected/configured yet. The provider adapter must make termination idempotent by operation ID to recover from a crash after provider success but before database acknowledgement.

## Database and operations

- Migrations: migrations/014_dedicated_server_registry.sql, migrations/016_provider_operation_outbox.sql, migrations/022_server_process_credentials.sql, migrations/023_bind_admission_to_server_process_generation.sql and migrations/024_idempotent_server_registration.sql.
- Apply through the existing explicit migration runner: npm run migrate -- plan, then after review npm run migrate -- up.
- API startup does not auto-apply migrations.
- Registry rows are intentionally not included in automatic cleanup. They are operational/audit records and require a separately approved retention policy.
- No production DB, provider credentials, hosting account, scheduler, alerting or UE dedicated-server process is configured.

## Validation status

PostgreSQL integration tests must exercise provisioning, token digest storage, heartbeat acceptance, sequence replay rejection, capacity bounds, allocator-owned state preservation and stale transition. Passing CI will prove the code against the disposable PostgreSQL 19 service only; it will not prove production deployment or Unreal integration.
