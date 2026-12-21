# 045 — Session-bound matchmaking ticket intake

## Scope and status

This stage provides the player-facing queue-intake boundary only. It lets an authenticated PSZ account create one waiting ticket, inspect its current ticket, and cancel it before a trusted matcher claims it.

It does not form matches, support parties, calculate skill/latency, choose a server, create a provider resource, issue admission grants, or initiate UE travel. Those steps must be implemented as separate trusted services.

## HTTP contract

All routes require HTTPS and an authenticated PSZ session.

### Create a ticket

`POST /v1/matchmaking/tickets`

Cookie session:
- Requires an allowlisted `Origin`.
- Requires a valid session-bound `X-PSZ-CSRF` token.
- Session cookie remains Secure and HttpOnly.

Native session:
- Requires the existing opaque `Authorization: Bearer pszs_...` session.
- Does not require browser Origin or CSRF headers.

JSON body has exactly these fields:

```json
{
  "requestId": "client-generated-idempotency-key",
  "region": "europe",
  "playlist": "containment",
  "buildId": "psz-0.1.0"
}
```

The account ID, ticket ID, status, match ID, creation time and expiry are never accepted from the client. The account ID is derived from the authenticated session. Request IDs are 1–128 ASCII characters from `A-Z a-z 0-9 . _ : -`; playlist IDs are 1–64 characters from `A-Z a-z 0-9 . _ -`; build IDs are 1–128 characters from `A-Z a-z 0-9 . _ + -`.

Allowed regions: `europe`, `north_america`, `south_america`, `asia`, `oceania`, `middle_east`, `africa`.

Only `containment` is currently enabled for queue intake. The HTTP handler returns `400 UNSUPPORTED_PLAYLIST` for other playlist IDs, and the durable ticket store independently rejects them as invalid commands. This prevents both external clients and internal callers from creating tickets that have no implemented matcher. The underlying ticket table retains a generic playlist column for migration compatibility; trusted direct SQL writes are not an application intake path.

Responses:
- `201 created`: a new ticket was persisted.
- `200 existing`: exact retry of the same account/request ID and queue parameters; returns the original ticket.
- `409 already_queued`: the account already has a different waiting ticket.
- `409 IDEMPOTENCY_CONFLICT`: the same request ID was reused with different queue parameters.
- `400 INVALID_REQUEST_BODY`: malformed JSON, extra fields, or invalid identifiers.
- `401`: missing/invalid session.
- `403`: disallowed Origin or failed CSRF.
- `429`: shared account/client rate limit exceeded.
- `503`: authentication, rate-limit or storage dependency unavailable.

### Inspect current ticket

`GET /v1/matchmaking/tickets/current`

Returns `{ "ticket": null }` when the account has no waiting or matched ticket; otherwise returns only that account's ticket.

### Cancel ticket

`POST /v1/matchmaking/tickets/current/cancel`

- Cancels only a ticket still in `waiting`.
- A ticket already marked `matched` is not cancellable (`409 TICKET_NOT_CANCELLABLE`).
- No active ticket returns `404 TICKET_NOT_FOUND`.

Responses are `Cache-Control: no-store`.

## Persistence and concurrency

Migration 028 creates `matchmaking_tickets` with the generic playlist identifier. Migration 061 migrates the former competitive playlist identifier to `containment`; the public HTTP boundary now rejects the retired identifier. The matcher and match table are constrained to `containment`.

The table has:
- Per-account idempotency uniqueness on `(account_id, request_id)`.
- A partial unique index allowing at most one `waiting` ticket per account.
- A queue index ordered by region, playlist, build and creation time.
- An expiry index for waiting tickets.
- States `waiting`, `matched`, `cancelled`, and `expired`.

The store uses a PostgreSQL transaction and account-scoped advisory lock before expiring an old ticket, checking the idempotency key, and inserting a new ticket. Cancellation takes the same account lock and row lock. Match formation acquires the same account locks for its selected tickets before taking ticket row locks, so enqueue/cancel cannot race a ticket from waiting into a match.

The default ticket lifetime is 180 seconds. The store constructor accepts only 30–900 seconds. The server, not the client, determines expiry using the PostgreSQL clock.

An account cannot create another queue ticket while its formed match remains `allocation_pending` or has an unexpired `allocated` assignment. The API returns `409 MATCH_ALREADY_ASSIGNED` with the match ID and current allocation state. A failed match expires its tickets, allowing the account to queue again. This guard prevents a player from entering another queue while the existing match is being allocated or its admission allocation is still active.

No ticket-history retention or cleanup job is configured in this stage. Old cancelled/expired/matched rows are retained so account/request idempotency history is not silently discarded; production retention and deletion policy must be decided before sustained operation. A matched ticket is a queue-state record, not proof that a match is still live; a future match lifecycle must own its completion transition.

The shared session rate limiter adds a separate `matchmaking` action with defaults of 10 requests/account/minute and 60 requests/trusted-client/minute. The client key must come from the existing trusted runtime/proxy resolver; raw client-supplied forwarding headers are not trusted by this module.

## Future matcher contract

A future matcher must:
- Claim tickets transactionally with `FOR UPDATE SKIP LOCKED`.
- Use the same account-scoped advisory-lock namespace as enqueue/cancel before changing a ticket's state or forming a match from it; acquire account locks before ticket row locks.
- Revalidate that tickets are still waiting and unexpired at commit.
- Persist the match ID and mark all tickets matched atomically with the corresponding match/roster record.
- Be idempotent across worker crash/retry.
- Only then call the existing trusted `POST /internal/matches/allocate` route with a complete roster.
- Never accept player-supplied account, match, server, or allocation identities as authority.

Party composition, playlist definitions, minimum/maximum team sizes, region fallback, skill and latency policy, queue priority, reconnect grace, and cancellation penalties remain product decisions. This ticket schema intentionally does not invent them.
