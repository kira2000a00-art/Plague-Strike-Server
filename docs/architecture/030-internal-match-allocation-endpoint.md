# 030 — Internal match allocation endpoint

## Route and permission

The API runtime registers:

`POST /internal/matches/allocate`

Only the configured matchmaker service principal can call this route. Its HMAC key receives `match:allocate` in addition to `reservation:issue`. Dedicated Server keys do not receive allocation permission; their permission remains `admission:redeem` only.

The route rejects browser Origin headers, non-JSON requests, malformed/oversized bodies, duplicate account/request IDs, extra fields, missing HMAC credentials, invalid signatures, expired signatures, replayed nonces, and callers without the required permission.

## Request

The authenticated matchmaker submits the current UUID match ID, its current UUID lease token, and the ten-player roster it has already formed:

```json
{
  "matchId": "11111111-1111-4111-8111-111111111111",
  "leaseToken": "22222222-2222-4222-8222-222222222222",
  "region": "europe",
  "buildId": "psz-0.1.0",
  "accountIds": [
    "psz-account-1", "psz-account-2", "psz-account-3", "psz-account-4", "psz-account-5",
    "psz-account-6", "psz-account-7", "psz-account-8", "psz-account-9", "psz-account-10"
  ],
  "allocationRequestIds": [
    "allocation-1", "allocation-2", "allocation-3", "allocation-4", "allocation-5",
    "allocation-6", "allocation-7", "allocation-8", "allocation-9", "allocation-10"
  ],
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

Exact retries with the same match ID, current lease token, authoritative roster, request IDs, expiry, and a still-live server assignment return the original assignment. Changed payloads, mismatched database roster, lost/expired lease, stale server heartbeat, or expired assignments fail closed.

## Security and scope

- The request must originate from a trusted matchmaker; account IDs and match IDs are not accepted from game clients.
- HMAC covers the exact HTTP method, request path, timestamp, nonce, and raw request-body digest.
- PostgreSQL nonce storage prevents HTTP request replay.
- The store locks the matchmaking row and verifies `allocation_pending`, the exact current lease token, unexpired lease and allocation window, region, build, and expiry. It compares all ten account/request-ID pairs with `matchmaking_match_players` before allocating. The match row remains locked through commit, fencing concurrent lease replacement/failure. It then serializes account locks and locks a candidate server row with `FOR UPDATE SKIP LOCKED`.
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
