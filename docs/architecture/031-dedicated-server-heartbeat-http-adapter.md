# 031 — Dedicated Server heartbeat HTTP adapter

## Route

The PostgreSQL API runtime registers:

`POST /internal/servers/heartbeat`

The route is available only over HTTPS through the existing API router. It rejects browser Origin headers, non-JSON requests, oversized/malformed payloads, unsupported lifecycle states, missing/invalid bearer credentials, and non-POST methods.

## Authentication

The Dedicated Server sends its provisioned one-time-returned heartbeat credential as:

`Authorization: Bearer pszsrv_<random-token>`

The credential is generated from 256 bits of random material. The registry stores only its SHA-256 digest. The endpoint never returns the token and does not accept a server ID from the request body; the registry resolves the instance from the token digest.

## Request

```json
{
  "sequence": 7,
  "status": "ready",
  "currentPlayers": 4
}
```

Only the monotonically increasing sequence, observed lifecycle state (`starting`, `ready`, `draining`, `unhealthy`), and current player count are accepted. The process cannot change its provisioned region, build, provider server ID, game port, or maximum capacity.

## Responses

- `200`: heartbeat accepted with server instance ID and authoritative registry status.
- `401 SERVER_CREDENTIAL_REQUIRED` or `SERVER_CREDENTIAL_INVALID`: missing or unknown bearer token.
- `409 HEARTBEAT_REPLAYED`: sequence is not greater than the last accepted sequence.
- `400 INVALID_HEARTBEAT`: malformed payload.
- `503 HEARTBEAT_UNAVAILABLE`: registry/database unavailable.

The registry transaction locks the server row, checks the credential digest and monotonic sequence, enforces the provisioned player capacity, preserves allocator-owned `allocated`/`in_match`/`draining` states against ordinary `ready` heartbeats, and requires an `offline` server to report `starting` before it can return to `ready`. The update also records heartbeat time using the database clock.

## Related control-plane operations

The heartbeat route is separate from the optional HMAC-authenticated orchestrator API described in docs/architecture/032-dedicated-server-orchestrator-control-plane.md. That API registers provider-created instances, marks servers draining, permits guarded termination, and triggers the stale sweep. It is disabled until its separate orchestrator key pair is configured.

## Remaining operations

- Registration is exposed only through the separate private orchestrator route; it does not provision cloud infrastructure.
- No automated heartbeat-token rotation/revocation endpoint is provided.
- The stale-server sweep can be invoked by the orchestrator or maintenance CLI but is not scheduled by the API process.
- No Unreal Dedicated Server code calls this endpoint yet.
- Production TLS termination, network policy, metrics, alerting, and secret delivery remain deployment tasks.
