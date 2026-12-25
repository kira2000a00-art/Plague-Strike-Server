# 034 — Provider operation worker process

## Purpose and deployment boundary

The provider operation worker is a separate Node.js process. It shares the API's PostgreSQL database and consumes provider_operations through PostgresProviderOperationStore. It is not started by the API server and must be supervised as its own service/container.

The worker is provider-neutral. It does not contain cloud credentials, vendor SDKs or a built-in provider implementation. Startup fails closed unless PROVIDER_WORKER_ADAPTER_MODULE points to an absolute path containing trusted deployment code.

## Adapter module contract

The configured module must export:

- createDedicatedServerProviderAdapter({ signal }): DedicatedServerProviderAdapter | Promise<DedicatedServerProviderAdapter>
- the returned object must implement terminateServer({ operationId, serverInstanceId, providerServerId, signal }): Promise<ProviderTerminationConfirmation>
- ProviderTerminationConfirmation is { status: "terminated" | "already_absent"; confirmationId: string }

The worker installs SIGINT/SIGTERM handlers before parsing configuration, importing the adapter or connecting to PostgreSQL. Its factory receives the startup AbortSignal and should stop initialization promptly when aborted. If shutdown is requested during startup, the worker does not begin polling or claiming operations. Any PostgreSQL pool already created is closed before exit.

The adapter module is executable code loaded into the worker process. Its factory receives the worker startup AbortSignal. Only deploy code from a controlled, reviewed artifact location. Do not point this variable at a user-writable directory or downloaded/unverified source.

The provider adapter must:
- use operationId as the provider idempotency key or equivalent reconciliation key;
- return a structured confirmation only after authoritative provider confirmation; an already-absent resource is successful only when a provider lookup confirms absence;
- never return success merely because a deletion request was accepted or queued;
- honor AbortSignal and enforce a network timeout;
- never log provider credentials or raw secret-bearing responses;
- distinguish retryable provider failures from permanent failures using ProviderOperationError with a safe code;
- finish within PROVIDER_WORKER_OPERATION_TIMEOUT_MS so the database lease remains valid.

The worker enforces the per-operation deadline by stopping its wait when the timeout signal aborts, even if the adapter ignores AbortSignal. It cannot forcibly terminate JavaScript code or guarantee that an underlying provider request stops; a non-conforming adapter may still complete an external side effect after the worker has scheduled a retry. Adapters must abort network requests promptly, and provider-side idempotency/reconciliation must make a repeated operation safe. The database lease must exceed the configured operation timeout by at least 10 seconds.

## Environment

Required:
- DATABASE_URL — PostgreSQL connection URL.
- DATABASE_SSL — explicit true or false.
- PROVIDER_WORKER_ADAPTER_MODULE — absolute path to the trusted adapter module.

Optional:
- DATABASE_SSL_CA — CA PEM, only when DATABASE_SSL=true.
- PG_POOL_MAX — 1–20, default 3.
- PROVIDER_WORKER_POLL_INTERVAL_MS — 250–60000, default 5000.
- PROVIDER_WORKER_BATCH_SIZE — 1–100, default 5. Claimed operations execute concurrently up to this bound.
- PROVIDER_WORKER_LEASE_SECONDS — 10–900, default 120. Must exceed operation timeout by at least 10 seconds.
- PROVIDER_WORKER_OPERATION_TIMEOUT_MS — 1000–300000, default 60000.
- PROVIDER_WORKER_MAX_ATTEMPTS — 1–100, default 12.
- PROVIDER_WORKER_HEARTBEAT_INTERVAL_MS — 1000–20000, default 10000.

The API and worker must use the same PostgreSQL database with all repository migrations applied.

## Build and run

Build the production bundle first:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

Then configure the three required environment variables and start the dedicated process:

```sh
npm run worker:provider-operations
```

The npm script runs dist/provider-operation-worker-main.js. It does not run the TypeScript source directly.

Run at least one worker replica under a process supervisor/container orchestrator with automatic restart. Multiple replicas are supported: PostgreSQL SKIP LOCKED claims and per-operation leases coordinate them. Configure the supervisor to send SIGTERM and allow enough shutdown grace time for the active provider calls to finish.

## Runtime behavior

1. Validate environment and adapter contract.
2. Connect to PostgreSQL and verify connectivity.
3. Create a unique worker UUID.
4. Claim a bounded batch using SKIP LOCKED.
5. Run provider calls concurrently, each with a timeout signal.
6. Acknowledge completion or schedule a safe retry using the current lease.
7. Read and log aggregate queue health only; no player identifiers, provider payloads or secrets are logged.
8. Poll again. Database/loop failures use bounded exponential polling backoff.

SIGINT/SIGTERM stops new polling and claims. The worker waits for the currently claimed batch to settle, then closes the PostgreSQL pool. It does not abandon in-flight provider requests deliberately.

A crash or forced termination is recovered by lease expiry and redelivery. Provider idempotency remains mandatory because a provider may have completed an operation before the worker crashed prior to database acknowledgement.

## Operations and monitoring

The worker emits structured JSON events:
- provider_worker_started / provider_worker_stopped;
- provider_worker_batch;
- provider_worker_health when aggregate counts change;
- provider_worker_cycle_failed with a generic safe error code;
- provider_worker_shutdown_requested.

The API's authenticated POST /internal/provider-operations/summary endpoint remains available to an external monitor. Alert on old pending operations, expired leases and any dead-letter count. The worker itself does not expose a public HTTP health port.

## Verification and limitations

CI verifies TypeScript, production build, unit tests and PostgreSQL 19 integration. The process-level integration test launches the compiled worker against the disposable CI database and a temporary fake adapter module. It deliberately terminates the worker after the fake provider records its side effect but before database acknowledgement, expires the lease, restarts the worker, and verifies that the same operation ID is reconciled without repeating the fake side effect. It then sends SIGTERM and verifies clean process exit. The fake adapter and state files exist only in the test's temporary directory; they are not production provider code. Unit tests also cover graceful shutdown waiting for an active batch, database failure backoff, environment validation, lease/timeout bounds and adapter signal delivery.

No concrete provider adapter, provider credentials, supervisor, container image, deployment, production database or production monitoring has been selected/configured. Therefore this process is implemented as an executable worker host, but it cannot perform real cloud termination until a trusted provider adapter is supplied and deployed.


## Worker instance liveness registry

Migration 017 adds `provider_worker_instances`, a retained process-lifecycle registry. Each process registers a fresh UUID in `starting` state before polling. It writes a PostgreSQL heartbeat every 10 seconds by default. All heartbeat timestamps and stale-age calculations use database time.

The authenticated `POST /internal/provider-workers/summary` endpoint returns active, stale and stopped worker counts, the oldest non-stopped heartbeat age, and the configured 30-second stale threshold. It is protected by the existing orchestrator HMAC identity and `server:maintenance` permission. The response contains no worker environment, connection strings, provider identifiers, credentials or raw errors.

A worker is active when it has no stopped timestamp and its last heartbeat is newer than the threshold. A non-stopped row older than the threshold is stale. Repeated worker-cycle failures mark its heartbeat `degraded` with a bounded safe error code; a successful cycle restores `healthy`. SIGINT/SIGTERM stops the heartbeat and records `stopped` after the active batch settles. SIGKILL, host failure or prolonged database outage leaves a non-stopped row that becomes stale after the threshold. Rows are retained; no worker history is automatically deleted.

`PROVIDER_WORKER_HEARTBEAT_INTERVAL_MS` defaults to 10000 ms and is bounded to 1000–20000 ms. A DB heartbeat proves only recent process-to-database communication. It does not prove provider adapter health, cloud-provider availability or game-server health; monitor worker liveness and operation queue health separately. If PostgreSQL cannot answer the summary query, the endpoint returns a generic 503 rather than a healthy response.
