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

The registry transaction locks the server row, checks the credential digest and monotonic sequence, enforces the provisioned player capacity, preserves allocator-owned `allocated`/`in_match`/`draining` states against ordinary `ready` heartbeats, and requires an `offline` server to report `starting` before it can return to `ready`. and updates heartbeat time using the database clock.

## Remaining operations

- No public or private HTTP provisioning route is provided; provisioning remains a trusted control-plane operation.
- No automated heartbeat-token rotation/revocation endpoint is provided.
- The stale-server sweep is not scheduled by this runtime.
- No Unreal Dedicated Server code calls this endpoint yet.
- Production TLS termination, network policy, metrics, alerting, and secret delivery remain deployment tasks.
