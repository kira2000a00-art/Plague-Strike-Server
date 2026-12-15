# 032 — Dedicated Server orchestrator control plane

## Purpose and boundary

This is a private control-plane adapter for a trusted hosting orchestrator. It records and manages Dedicated Server instances after an external provider has created them. It does not call a cloud API, create VMs, build images, install Unreal Server binaries, assign public IPs, or terminate provider resources.

The route is opt-in. It is composed only when both SERVER_ORCHESTRATOR_SERVICE_KEY_ID and SERVER_ORCHESTRATOR_SERVICE_SECRET are present. The two values are optional as a pair for backward-compatible deployment; if one is supplied without the other, configuration fails. The secret must contain at least 32 UTF-8 bytes and the key ID must be unique from matchmaker and per-server keys.

The orchestrator principal receives only:
- server:register
- server:maintenance
- server:drain
- server:terminate

It has a distinct identity from the matchmaker (reservation:issue, match:allocate) and every Dedicated Server (admission:redeem). All calls use the existing HMAC-SHA-256 method/path/body/timestamp/nonce authentication and PostgreSQL replay store. Browser Origin headers are rejected.

## Endpoints

### Register a provider-created server

POST /internal/servers/register

Request:

~~~json
{
  "providerServerId": "provider-instance-1001",
  "region": "europe",
  "buildId": "psz-0.1.0",
  "gamePort": 7777,
  "maxPlayers": 16
}
~~~

The API validates the strict request schema, creates a UUID registry identity, generates a random 256-bit heartbeat bearer token, and stores only its SHA-256 digest. The raw heartbeat token is returned once in the 201 response with Cache-Control: no-store. The orchestrator must securely deliver it to the correct Dedicated Server process secret store. The endpoint does not accept a client-supplied serverInstanceId.

A providerServerId uniqueness conflict or database failure fails closed; no fake instance is returned.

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

The orchestrator must only stop/delete the provider resource after receiving 200 terminated. This endpoint changes registry state; it does not stop the provider VM itself.

## Reservation/termination race protection

Reservation creation locks the assigned server_instances row, verifies that it remains allocated, in_match or draining with a fresh heartbeat, and locks/verifies the exact unexpired match allocation. The requested reservation expiry cannot exceed the allocation expiry. It then creates or reuses the idempotent reservation within the same transaction.

The lock order means:
- if reservation issuance wins first, termination sees the live reservation and returns 409 SERVER_STILL_IN_USE;
- if termination wins first, reservation issuance sees terminated and fails closed.

Existing match allocations on a draining server remain resolvable, but no new match allocation can select that server.

## Status and error behavior

- 201: server registered; raw heartbeat credential returned once.
- 200: stale sweep completed, server drained, or server terminated.
- 400: malformed body or registration fields.
- 401/403: missing/invalid HMAC or missing permission.
- 404: unknown server ID/route.
- 409 SERVER_STATE_CONFLICT: server cannot enter draining from its current state.
- 409 SERVER_NOT_DRAINED: termination requested before drain/offline.
- 409 SERVER_STILL_IN_USE: active players, allocations or reservations remain.
- 503: registry/database operation unavailable; internal errors are not returned.

## Maintenance scheduling

The API does not start a background timer. The orchestrator can invoke the signed stale-sweep endpoint, or an external scheduler can run:

- npm run maintenance -- --dry-run
- npm run maintenance -- --apply

The CLI reports stale instance counts and marks stale provisioning/starting/ready/allocated/in_match/draining/unhealthy records offline using the separate startup and heartbeat thresholds. No cron, cloud scheduler, or orchestration worker is configured in this repository.

## Deployment requirements not yet completed

- Select and integrate a hosting provider API.
- Store the orchestrator HMAC key and each returned heartbeat token in a secret manager.
- Provision Dedicated Server images/builds and securely inject server identity and heartbeat token.
- Configure external scheduling, retry policy, alerting and reconciliation for provider/database partial failures.
- Add provider termination acknowledgement and idempotent reconciliation.
- Implement heartbeat and graceful drain in the Unreal Dedicated Server process.
- Test with a real provider-created server and production TLS/network policy.

Passing CI proves the adapter and PostgreSQL transactions against the disposable PostgreSQL test service only. It does not prove provider integration or production operation.
