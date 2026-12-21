# 033 — Provider operation outbox and reconciliation

## Scope

The provider-operation outbox bridges PostgreSQL lifecycle state and an external hosting-provider API. It is provider-neutral by design. It does not select a vendor, create VMs, authenticate to a cloud API, or claim exactly-once external side effects.

Migrations: migrations/016_provider_operation_outbox.sql and migrations/063_provider_termination_confirmation.sql.

## Transactional enqueue

When a Dedicated Server passes the existing drain/usage checks, PostgresDedicatedServerRegistry.markTerminated performs the following in one PostgreSQL transaction:

1. Locks the server_instances row.
2. Confirms status is draining or offline.
3. Expires only already-expired allocations and admission reservations.
4. Confirms zero heartbeat-reported players and no active allocation/reservation.
5. Sets registry status to terminated and replaces the heartbeat token digest.
6. Inserts one terminate_server operation into provider_operations.
7. Commits both state change and operation together.

A unique constraint on (server_instance_id, operation_type) makes retries idempotent. If the registry is already terminated, a repeated request returns the same persisted operation state rather than creating a duplicate.

The registry's terminated status means the game server is permanently removed from matchmaking and its heartbeat credential is revoked. It does not, by itself, prove that the external VM has been deleted. The API reports final `terminated` only when the outbox row is completed and contains provider confirmation evidence; legacy completed rows without evidence are surfaced for operator review rather than treated as confirmed.

## Outbox schema

Each operation stores:
- immutable operation UUID used as the provider idempotency key;
- server registry UUID and provider-owned instance ID;
- allowlisted operation type;
- status: pending, processing, completed or dead_letter;
- attempt count and next available time;
- worker UUID, random lease token and lease expiry while processing;
- bounded machine-readable error code;
- created/updated/completed timestamps.

Provider credentials, raw provider response bodies, raw exception messages and heartbeat secrets are never stored in this table.

## Claim and lease behavior

PostgresProviderOperationStore.claim claims at most 100 due operations using a single FOR UPDATE SKIP LOCKED update. Multiple workers can safely claim concurrently without receiving the same live lease. Default batch size is 10 and default lease duration is 60 seconds; accepted lease duration is 10–900 seconds.

A worker gets a fresh random lease token for each claimed operation. Complete/fail writes require:
- matching operation ID;
- current lease token;
- status still processing;
- lease not expired according to the database clock.

If a worker crashes, another worker can reclaim the operation after locked_until. The stale worker cannot acknowledge the reclaimed lease.

## Provider adapter contract

DedicatedServerProviderAdapter.terminateServer receives:
- operationId — stable idempotency key;
- serverInstanceId — PSZ registry UUID;
- providerServerId — provider-owned resource ID.

The adapter must treat duplicate delivery of the same operation ID as the same desired action. If the provider reports that the resource is already absent, the adapter should reconcile that as successful termination. The adapter must not treat arbitrary provider errors as success.

The worker performs provider I/O outside database transactions. After success it acknowledges the operation with the current lease. If the provider succeeds but the worker crashes before acknowledgement, the operation is delivered again after lease expiry. PostgreSQL cannot guarantee exactly-once side effects across an external network boundary; provider-side idempotency/reconciliation is mandatory.

## Retry policy

- First retry delay: 5 seconds.
- Exponential backoff: min(3600, 5 * 2^(attempt - 1)) seconds.
- Default maximum: 12 failed attempts.
- Error values are reduced to a code matching [a-z0-9_]{1,64}; arbitrary provider messages and secrets are discarded.
- After the configured maximum, the operation enters dead_letter and is no longer automatically claimed.

The orchestrator endpoint returns:
- 202 termination_queued with operation ID while pending/processing;
- 200 terminated only when the outbox operation is completed;
- 503 PROVIDER_TERMINATION_REQUIRES_OPERATOR when the operation is dead-lettered.

## Operational summary endpoint

POST /internal/provider-operations/summary requires server:maintenance and an exact empty JSON object. It returns counts for pending, processing, completed and dead_letter operations, the number of expired processing leases, and the age in seconds of the oldest pending operation. It exposes no provider credentials or raw provider error details. An external monitor can poll this endpoint and alert on growing backlog, expired leases or any dead-letter count.

## Operator recovery

POST /internal/provider-operations/{operationId}/retry requires the isolated orchestrator principal's server:maintenance permission and an exact empty JSON object. It only requeues a dead-lettered operation, resets its attempt counter, preserves the same operation ID and returns 202. It cannot reset pending, processing or completed operations.

Before retrying, an operator must inspect the provider resource state. The same operation ID is deliberately reused so the provider adapter can reconcile a prior attempt that may have succeeded before a worker crash.

## Deployment and monitoring requirements

Not yet implemented/configured:
- a concrete provider adapter and its credentials in a secret manager;
- a deployed/supervised worker process with a concrete provider adapter;
- worker supervision, shutdown handling and lease duration matched to provider API timeouts;
- an external monitor/alert policy that polls the summary endpoint and pages on stale backlog, expired leases or dead-letter operations;
- provider-side idempotency or a reliable resource-state lookup;
- a manual incident runbook for dead-lettered resources.

The API route only persists and exposes queue state; it does not start a worker. A standalone worker process is implemented in src/provider-operation-worker-main.ts and launched with npm run worker:provider-operations after the production build. It requires a trusted absolute-path adapter module. The process itself is not deployed or supervised yet.

## Verification

PostgreSQL integration tests exercise concurrent claims, lease expiry/reclaim, stale lease rejection, completion, bounded dead-lettering and explicit operator retry. Unit tests verify adapter invocation, stable idempotency key forwarding, retry backoff and suppression of raw provider errors. CI against disposable PostgreSQL 19 does not prove behavior against a real hosting provider.
