# 048 — Trusted Dedicated Server match lifecycle

## Purpose

This contract covers the server-authenticated Competitive Containment 5v5 lifecycle from match start through renewal and terminal completion. It records only the authoritative match outcome currently defined by the backend contract; it does not invent round scores, kills, deaths, or other gameplay statistics.

## Server authentication and request shape

The Dedicated Server sends both credentials belonging to its currently enrolled process:

- `Authorization: Bearer pszsrv_...`
- `X-PSZ-Process-Credential: pszproc_...`

The backend hashes both values and resolves them to one non-terminated server instance. The submitted process generation must match the currently enrolled generation, and the server must have a fresh heartbeat. A stale process cannot mutate a match after credential rotation.

All events use `POST /internal/matches/lifecycle`. The match ID is checked against the allocator-assigned server; the request never chooses its own server.

Start:
```json
{"matchId":"<uuid>","event":"started","processGeneration":1,"sequence":0}
```

Renew:
```json
{"matchId":"<uuid>","event":"renew","processGeneration":1,"sequence":1}
```

Complete:
```json
{"matchId":"<uuid>","event":"completed","outcome":"team_0_win","processGeneration":1,"sequence":2}
```

Allowed outcomes are `team_0_win`, `team_1_win`, `draw`, and `no_contest`. The server process is trusted to report the outcome; this does not cryptographically prove that its game simulation was honest. Client-submitted outcomes are not accepted. The exact-key request schema is size bounded.

The sequence is strictly monotonic per match. An exact retry with the same sequence, event and outcome is idempotent. Reuse of a sequence with a conflicting event/outcome and lower sequence numbers are rejected.

## Start and rolling lease

Migration 030 adds `in_progress`, the lifecycle sequence/event, start time and lease expiry. A start is accepted only from `allocated`; renewal is accepted only from `in_progress`.

Before a start, renewal or completion, the store verifies the authenticated server assignment, process generation, fresh heartbeat, immutable ten-player roster and exactly ten unexpired allocations bound to that match, server and process generation. Start and renewal extend all ten allocation expiries together to 120 seconds in one PostgreSQL transaction. A partial extension rolls back.

The 120-second lease is a rolling allocation lease, not a match-duration limit. If the lease expires, completion will fail closed and will not resurrect allocations.

## Completion and atomic release

Migration 031 adds terminal `completed` state, completion timestamp, an immutable one-row-per-match result record and the `released` allocation state.

A completion is accepted only for an `in_progress` match with a still-live lease and the complete active ten-player allocation set. In one transaction the backend:

1. Persists the server-reported outcome with server instance, process generation and lifecycle sequence.
2. Transitions all ten active allocations to `released` (exactly ten rows or the transaction rolls back), and invalidates every still-reserved admission grant for that match by cancelling its reservation and clearing the protected token.
3. Marks the match `completed`, stores `completed_at`, clears the rolling lease and advances the lifecycle sequence.
4. Moves an `in_match` server to `allocated` (a `draining` server remains draining). It does not trust a pre-completion heartbeat to make the server reusable. Only a subsequent fresh heartbeat reporting zero connected players and no active allocations or unredeemed reservations may transition `allocated` to `ready`.

A repeated exact completion is acknowledged only if the stored outcome matches and all ten allocations are already released. A conflicting outcome cannot overwrite the stored result. Released allocations no longer block a player's next queue request. The queue's current-ticket lookup no longer reports a completed match as active.

## Explicit limits

- The result currently stores the match outcome only. Round scores, per-player statistics, ranking/MMR changes, rewards and anti-cheat adjudication are not defined by this contract.
- The Dedicated Server lifecycle route is backend code only; it is not yet called by the actual UE 5.8/Linux Dedicated Server process and has not been live-tested.
- Expired-lease crash recovery is implemented as a separate bounded maintenance reconciliation: it fails the match closed, expires allocations and tickets, invalidates pending grants and marks the assigned server offline without fabricating a result. It is not an automatic scheduler and has not been live-tested with a real server process.
- Disconnect/reconnect, public server address/travel payload and UE travel remain unimplemented.
- No provider, paid cloud resource, production secret, deployment or billing is selected.
- Backend CI against disposable PostgreSQL 19 is not proof of live Dedicated Server, client, device or production-hosting behavior.
