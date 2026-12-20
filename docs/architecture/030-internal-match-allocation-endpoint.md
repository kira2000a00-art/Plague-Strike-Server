# 030 — Internal match allocation endpoint

## Route and permission

The API runtime registers:

`POST /internal/matches/allocate`

Only the configured matchmaker service principal can call this route. Its HMAC key receives `match:allocate` in addition to `reservation:issue`. Dedicated Server keys do not receive allocation permission; their permission remains `admission:redeem` only.

The route rejects browser Origin headers, non-JSON requests, malformed/oversized bodies, duplicate account/request IDs, extra fields, missing HMAC credentials, invalid signatures, expired signatures, replayed nonces, and callers without the required permission.

## Request

The authenticated matchmaker submits a roster that it has already formed:

```json
{
  "matchId": "match-1001",
  "region": "europe",
  "buildId": "psz-0.1.0",
  "accountIds": ["psz-account-1", "psz-account-2"],
  "allocationRequestIds": ["allocation-1", "allocation-2"],
  "expiresAtSeconds": 1790000000
}
```

The API does not accept a server ID from the request. It selects one healthy ready server matching region and build, with enough available capacity for the complete roster, then atomically creates all per-player allocation rows and transitions the server to allocated. Servers marked draining are excluded from new matches; their already-created allocations remain resolvable for admission and match completion.

## Responses

- `200`: allocated, with the chosen server instance ID and each account's allocation request ID.
- `409 NO_SERVER_CAPACITY`: no matching healthy server can fit the roster.
- `409 ALLOCATION_CONFLICT`: duplicate/mismatched match, account, or allocation request.
- `401/403`: missing/invalid service authentication or insufficient permission.
- `503 ALLOCATION_UNAVAILABLE`: storage failure; internal database details are not returned.

Exact retries with the same match ID, complete roster, request IDs, expiry, and a still-live server assignment return the original assignment. Changed payloads, stale server heartbeat, or expired assignments fail closed.

## Security and scope

- The request must originate from a trusted matchmaker; account IDs and match IDs are not accepted from game clients.
- HMAC covers the exact HTTP method, request path, timestamp, nonce, and raw request-body digest.
- PostgreSQL nonce storage prevents HTTP request replay.
- The store serializes match and account locks, then locks a candidate server row with `FOR UPDATE SKIP LOCKED`.
- The complete roster is inserted in one transaction. A failed insert rolls back the server status transition.
- Capacity is conservative: current connected players plus unexpired player allocations must fit within `max_players`.

## What remains outside this endpoint

This endpoint allocates an already-formed roster. It is not a matchmaking ticket service and does not:
- authenticate player requests or verify party membership;
- create, group, cancel, or requeue matchmaking tickets;
- select by measured latency, skill, playlist, party policy, or region fallback;
- provision cloud instances or invoke Agones/Edgegap;
- send server endpoints to players or implement UE client travel;
- validate the connecting player's live Steam/EOS session inside Unreal;
- manage match start/end, player disconnects, server shutdown, or results.

No production matchmaker or hosting provider is selected or deployed. The endpoint is a private control-plane primitive for a trusted matchmaker integration.
