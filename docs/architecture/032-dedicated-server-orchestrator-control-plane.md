# 032 — Dedicated Server orchestrator control plane

## Purpose and boundary

This is a private control-plane adapter for a trusted hosting orchestrator. It records and manages Dedicated Server instances after an external provider has created them. It does not call a cloud API, create VMs, build images, install Unreal Server binaries, assign public IPs, or terminate provider resources.

The route is opt-in. It is composed only when SERVER_ORCHESTRATOR_SERVICE_KEY_ID and SERVER_ORCHESTRATOR_SERVICE_SECRET are present. The two values are optional as a pair for backward-compatible deployment; if one is supplied without the other, configuration fails. The secret must contain at least 32 UTF-8 bytes and the key ID must be unique from the matchmaker key. When enabled, SERVER_PROCESS_CREDENTIAL_ROTATION_ENCRYPTION_KEY_BASE64 is also required and must decode to a dedicated 32-byte AES-256 key. Keep it in secret management; do not reuse the registration-outbox, admission-token, signing or HMAC keys.

The orchestrator principal receives only:
- server:register
- server:maintenance
- server:drain
- server:terminate
- server:credential:rotate

It has a distinct identity from the matchmaker (reservation:issue, match:allocate) and every Dedicated Server process credential (admission workload identity). Orchestrator and matchmaker calls use the existing HMAC-SHA-256 method/path/body/timestamp/nonce authentication and PostgreSQL replay store. Browser Origin headers are rejected.

## Endpoints

### Register a provider-created server

POST /internal/servers/register

Request:

~~~json
{
  "registrationRequestId": "30000000-0000-4000-8000-000000000003",
  "providerServerId": "provider-instance-1001",
  "region": "europe",
  "buildId": "psz-0.1.0",
  "gamePort": 7777,
  "maxPlayers": 16,
  "heartbeatToken": "pszsrv_<43-character-base64url-secret>",
  "admissionCredential": "pszproc_<43-character-base64url-secret>"
}
~~~

Before the first call, the orchestrator generates and durably stores a UUID registrationRequestId plus independent random 256-bit heartbeatToken and admissionCredential values. It sends these values with the immutable provider server fields and must retain them until registration is conclusively complete. The API validates the strict request schema, creates the UUID registry identity on first use, and stores only the request UUID and SHA-256 credential digests. The initial process generation is 1. The raw credentials are returned with Cache-Control: no-store and must be securely delivered to the correct Dedicated Server process secret store; they have different purposes and must not be reused.

Registration is idempotent across a lost response: retrying with the exact same registrationRequestId, providerServerId, server fields and credentials returns the same serverInstanceId and credentials (201 on creation, 200 on exact retry). A reused providerServerId or registrationRequestId with any different field or credential returns 409 REGISTRATION_CONFLICT. The API never returns a different secret for an existing registration. The orchestrator must persist its candidate secrets before the first request; if it loses those local values, the API cannot recover raw secrets from their stored hashes.

### Durable orchestrator registration outbox

Migration 025 adds `server_registration_outbox`, which is separate from `provider_operations`: it tracks the earlier registration handshake, not cloud provisioning or termination. After a provider has created a server resource, the orchestrator calls `PostgresServerRegistrationStore.enqueue` with its immutable provider ID, region, build, game port and capacity. The store creates one stable registration request UUID and two independent 256-bit credentials. A unique provider-server constraint makes repeated enqueue calls recover the same request and exact same secrets; a changed immutable payload is a conflict.

The two raw credentials are encrypted with AES-256-GCM before storage. The dedicated 32-byte encryption key is supplied through `SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64`; it must be held in a secret manager and must not reuse `ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64` or any signing key. Authenticated encryption uses the registration UUID and credential purpose as additional authenticated data. PostgreSQL stores ciphertext, never plaintext credentials. Loss or rotation of this key without a planned re-encryption procedure makes pending registrations unrecoverable and must be treated as a key-recovery incident.

The `worker:server-registration` process claims bounded batches using `FOR UPDATE SKIP LOCKED` and expiring per-item leases. It sends the exact stored request to `POST /internal/servers/register` using the existing HMAC service-request signature. A successful 200/201 response is accepted only when it returns the same server UUID shape, process generation 1, both exact credentials and a non-terminated lifecycle state. A timeout, connection loss or worker crash after backend commit leaves the row retryable; the next worker sends the same request UUID and secrets, allowing the backend registration idempotency check to return the same server identity. The worker then records the server UUID and marks the queue row completed.

Transient network, timeout, 429 and 5xx failures use bounded exponential retry; permanent 4xx, registration conflicts and credential/identity mismatches enter `dead_letter`. Operators can explicitly call the store's `retryDeadLetter` method after inspecting and correcting the conflict. There is deliberately no public HTTP retry route for this queue yet; production operator tooling and authorization remain a deployment task. Error storage contains only bounded error codes, not raw provider responses, request bodies or credentials. The worker has graceful SIGINT/SIGTERM shutdown, bounded operation timeouts, worker liveness heartbeats and structured logs that omit secrets.

The worker requires:
- `DATABASE_URL`, `DATABASE_SSL`, and optional `DATABASE_SSL_CA`;
- `SERVER_REGISTRATION_API_ORIGIN` (exact HTTPS origin);
- `SERVER_ORCHESTRATOR_SERVICE_KEY_ID` and `SERVER_ORCHESTRATOR_SERVICE_SECRET`;\n- `SERVER_PROCESS_CREDENTIAL_ROTATION_ENCRYPTION_KEY_BASE64` (dedicated canonical Base64 32-byte AES-256 key; required when orchestrator routes are enabled);
- `SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64` (canonical Base64 for a dedicated 32-byte key);
- optional `SERVER_REGISTRATION_PG_POOL_MAX`, `SERVER_REGISTRATION_POLL_INTERVAL_MS`, `SERVER_REGISTRATION_BATCH_SIZE`, `SERVER_REGISTRATION_LEASE_SECONDS`, `SERVER_REGISTRATION_TIMEOUT_MS`, and `SERVER_REGISTRATION_MAX_ATTEMPTS`.

Run the compiled worker with `npm run worker:server-registration`. Migrations are still applied separately by the deployment process; the worker does not auto-migrate.

This queue begins after the hosting provider has created the resource. Provider create/provision API integration and recovery of a provider-create response lost before enqueue are handled by the separate provisioning workflow in document 035. Provider-neutral secret-delivery orchestration and process readiness are handled by document 036. A concrete provider secret-manager adapter, actual Dedicated Server process delivery and Unreal Engine startup remain provider-specific work; do not claim they are implemented by this registration outbox.

### Rotate the active process admission credential

POST /internal/servers/{serverInstanceId}/rotate-admission-credential

The caller needs `server:credential:rotate`. The orchestrator generates a cryptographically random `pszproc_` candidate credential and retains it securely before sending this exact JSON body:

~~~json
{
  "expectedProcessGeneration": 1,
  "admissionCredential": "pszproc_<43-character-base64url-secret>"
}
~~~

The API locks the server row and requires the supplied expected generation to match the current generation. A fresh rotation is allowed only for `provisioning` or `offline` instances with zero connected players and no unexpired allocations or reservations. It increments `process_generation`, stores the candidate's SHA-256 digest, and inserts a durable rotation record in the same transaction. The record contains the candidate encrypted with AES-256-GCM using the dedicated rotation key and `rotationId` plus server identity as authenticated additional data; plaintext is never stored. The stable `rotationId` is unique, and only one rotation may commit for a server generation. Only the active generation's encrypted recovery record is retained; committing a later generation deletes the superseded record in the same transaction. Loss of the dedicated encryption key makes the current in-flight recovery record unreadable, so key rotation must first decrypt and re-encrypt every retained active record under a controlled migration; never replace the key directly. The response returns the candidate credential and new generation with Cache-Control: no-store. If the response is lost or the API process restarts, the orchestrator retries with a fresh service-request nonce and the same `rotationId`, expected generation and candidate; the API decrypts the committed record and returns the same result without incrementing the generation again. Reusing an ID with different inputs, or submitting a competing operation for the same generation, returns 409. The prior credential is invalidated immediately; the independent heartbeat bearer is unchanged, while the per-generation heartbeat sequence resets to zero so the replacement process can start at sequence 1. Terminated instances cannot be re-enrolled.

The orchestrator must deliver the candidate only to the intended replacement process through its secret-delivery mechanism. This API does not itself generate the candidate, restart the process or deliver secrets to a provider. The credential is used by the private player-grant redemption handler. The handler resolves its active generation, and the PostgreSQL consumption transaction locks the server row and compares that generation atomically before consuming the reservation. Match allocations and admission reservations retain the generation they were created for. Heartbeat requests also include the process generation and are rejected after rotation if they come from the previous process.

### Trigger stale-server reconciliation

POST /internal/servers/sweep-stale

The body must be exactly {}. The registry marks at most 1,000 instances offline. Live instances use SERVER_HEARTBEAT_MAX_AGE_SECONDS (default 30 seconds); provisioning instances without a heartbeat use SERVER_PROVISIONING_TIMEOUT_SECONDS (default 300 seconds) and are measured from created_at. The separate startup threshold avoids marking a legitimate slow provider boot offline after only one heartbeat interval. The operation uses database time and FOR UPDATE SKIP LOCKED; it preserves rows and allocation/reservation history.

### Drain an instance

POST /internal/servers/{serverInstanceId}/drain

The body must be exactly {}. A server in provisioning, starting, ready, allocated, in_match or unhealthy state transitions to draining. An offline instance cannot be drained because the process is not known to be reachable. The match allocator selects only ready servers, so a draining instance receives no new match. Existing active allocations remain resolvable for admission and completion of the assigned match. Repeating the request is idempotent.

### Terminate a drained instance

POST /internal/servers/{serverInstanceId}/terminate

The body must be exactly {}. Termination is allowed only when:
- registry status is draining or offline;
- heartbeat-reported current_players is zero;
- no unexpired match_allocations row remains in allocated;
- no unexpired admission_reservations row remains reserved.

Expired allocation and reservation rows are transitioned to expired inside the same transaction. The server row is locked, so new allocations and reservation issuance serialize against termination. Successful termination sets status terminated and replaces the stored heartbeat-token digest, invalidating the prior heartbeat bearer. Repeating a successful termination is idempotent.

The registry transition and a `terminate_server` provider operation are committed atomically in one PostgreSQL transaction. The raw provider action is performed later by a leased outbox worker, outside the database transaction. The endpoint returns 202 `termination_queued` with an operation ID while provider work is pending; it returns 200 `terminated` only when the corresponding provider operation is already completed. A dead-lettered operation returns 503 `PROVIDER_TERMINATION_REQUIRES_OPERATOR`. The API itself never calls a provider SDK.

## Reservation/termination race protection

Reservation creation locks the assigned server_instances row, verifies that it remains allocated, in_match or draining with a fresh heartbeat, and locks/verifies the exact unexpired match allocation. The requested reservation expiry cannot exceed the allocation expiry. On allocated or in_match servers it may create or reuse the idempotent reservation. On a draining server it may only recover an already-existing, matching, unexpired reservation after a lost response; it must not create a new reservation. This lets a player complete an already-started admission while preventing new admissions during drain.

The lock order means:
- if reservation issuance wins first, termination sees the live reservation and returns 409 SERVER_STILL_IN_USE;
- if termination wins first, reservation issuance sees terminated and fails closed.

Existing match allocations on a draining server remain resolvable, but no new match allocation can select that server.

## Status and error behavior

- 201: new server registration committed; raw heartbeat and process admission credentials returned with no-store.
- 200: exact registration retry recovered the same server identity and caller-retained credentials.
- 409 REGISTRATION_CONFLICT: provider server ID or registration request UUID already belongs to a different registration payload.
- 200: stale sweep completed, server drained, or provider termination already confirmed by the outbox.
- 202: provider termination durably queued; operation ID is returned for tracking.
- 503 `PROVIDER_TERMINATION_REQUIRES_OPERATOR`: provider termination exhausted its retry policy and requires an explicit operator retry.
- 400: malformed body or registration fields.
- 401/403: missing/invalid HMAC or missing permission.
- 404: unknown server ID/route.
- 409 SERVER_STATE_CONFLICT: server cannot enter draining from its current state.
- 409 SERVER_NOT_DRAINED: termination requested before drain/offline.
- 409 SERVER_STILL_IN_USE: active players, allocations or reservations remain.
- 503: registry/database operation unavailable; internal errors are not returned.

### Inspect provider operation health

POST /internal/provider-operations/summary

The body must be exactly {} and the caller needs server:maintenance. The response reports pending, processing, completed and dead-letter counts, expired processing leases, and the age of the oldest pending operation. It is intended for an external monitor; it does not start or run the worker.

### Retry a dead-lettered provider operation

POST /internal/provider-operations/{operationId}/retry

The body must be exactly {} and the caller needs server:maintenance. This operation requeues only a dead-lettered item, resets its attempt counter, and preserves the same operation ID. A completed, pending or currently leased item cannot be requeued through this route. Operators must first inspect the provider's actual resource state. The provider adapter must treat repeated termination for the same operation ID as idempotent, including the case where the provider resource is already absent.

## Durable provider operation outbox

Migration 016 creates provider_operations. A successful registry termination and insertion of the provider termination operation happen in the same PostgreSQL transaction. This prevents a crash between committing the server state and recording the provider action.

Workers claim bounded batches with FOR UPDATE SKIP LOCKED and a per-operation lease. Expired leases can be reclaimed by another worker. Completion and failure require the current lease token and an unexpired lease, preventing a stale worker from acknowledging work claimed by another worker. Failures store only a bounded error code, never raw provider responses or secrets. Retry delay grows exponentially from five seconds and is capped at one hour; after 12 failed attempts the item enters dead_letter. The operator retry route explicitly resets attempts after external inspection.

The worker calls a provider-neutral adapter contract. It sends operationId as the provider idempotency key. A worker crash after the provider accepted termination but before PostgreSQL acknowledgement can cause the same operation to be delivered again; exactly-once external side effects cannot be guaranteed by PostgreSQL alone, so the selected provider adapter must implement idempotent termination/reconciliation by operationId and providerServerId.

## Maintenance scheduling

The API does not start a background timer. The orchestrator can invoke the signed stale-sweep endpoint, or an external scheduler can run:

- npm run maintenance -- --dry-run
- npm run maintenance -- --apply

The CLI reports stale instance counts and marks stale provisioning/starting/ready/allocated/in_match/draining/unhealthy records offline using the separate startup and heartbeat thresholds. No cron, cloud scheduler, or orchestration worker is configured in this repository.

## Deployment requirements not yet completed

- Select and integrate a hosting provider API and implement provider create/terminate adapters with provider-side idempotency/reconciliation.
- Store the orchestrator HMAC key, each returned heartbeat token, and each orchestrator-retained process admission credential in a secret manager.
- Provision Dedicated Server images/builds and securely inject server identity, heartbeat token and the active process admission credential.
- Deploy and supervise `worker:server-registration` with the dedicated encryption key; configure alerting and operator handling for dead-letter registrations.
- Configure external scheduling, retry policy, alerting and reconciliation for provider/database partial failures.
- Run the provider-termination outbox worker under an external supervisor/scheduler and monitor pending, expired-lease and dead-letter counts.
- Implement durable reconciliation for provider resources created successfully but not yet enqueued in the registration outbox.
- Implement heartbeat and graceful drain in the Unreal Dedicated Server process.
- Test with a real provider-created server and production TLS/network policy.

Passing CI proves the adapter and PostgreSQL transactions against the disposable PostgreSQL test service only. It does not prove provider integration or production operation.
