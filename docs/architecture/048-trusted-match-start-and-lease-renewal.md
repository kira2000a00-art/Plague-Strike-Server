# 048 — Trusted Dedicated Server match start and rolling lease renewal

## Purpose

This stage adds the first live-match lifecycle transition for Mutation Wars 5v5. It does not add match completion, results, reconnect, or client travel.

## Server authentication

The Dedicated Server sends its registered heartbeat bearer token and current process credential:
- `Authorization: Bearer pszsrv_...`
- `X-PSZ-Process-Credential: pszproc_...`

The backend hashes both values and resolves them against the same non-terminated server instance. The submitted process generation must match the currently enrolled generation. A stale process cannot start or renew a match after credential rotation.

The request is accepted only from a server with a fresh heartbeat and an allocator-owned state (`allocated`, `in_match`, or `draining`). The match ID is checked against the server assigned by the trusted allocator; it is never used to select a server.

## API

`POST /internal/matches/lifecycle`

Start:
```json
{"matchId":"<uuid>","event":"started","processGeneration":1,"sequence":0}
```

Renew:
```json
{"matchId":"<uuid>","event":"renew","processGeneration":1,"sequence":1}
```

The sequence is monotonic per match. Exact retries with the same sequence and event are idempotent; lower or reused conflicting sequences are rejected. The body has an exact-key schema and is size bounded.

## Atomic transition

Migration 030 adds `in_progress`, process lifecycle sequence/event, start time and active lease expiry to `matchmaking_matches`.

A start is accepted only while the match is `allocated`; renewal is accepted only while `in_progress`. Before either write, the store verifies:
- the match is assigned to the authenticated server;
- the current process generation matches;
- the server heartbeat is fresh;
- the immutable Mutation Wars roster contains exactly ten players;
- exactly ten unexpired allocations exist for the same match, server and process generation.

All ten allocation expiries are extended together to 120 seconds in one PostgreSQL transaction. A partial extension rolls back. The match row records the event sequence and lease expiry in that transaction. A start changes server state from `allocated` to `in_match`; `draining` is preserved so the server receives no new assignments but may finish its existing match.

If the lease has already expired, this endpoint will not resurrect it. An exact retry is successful only while all ten allocation leases remain active. The player queue guard also treats an `in_progress` match as assigned while `lease_expires_at` is in the future, even after the original 15-minute bootstrap deadline; once the rolling lease expires, the account may queue again.

## Operational limits

- The 120-second lease is a rolling allocation lease, not a match-duration limit. The Dedicated Server must renew before expiry; cadence and watchdog integration remain to be connected to the actual UE 5.8/Linux server process.
- This endpoint is not yet wired into UE code and has not been tested against a live Dedicated Server.
- There is no match-end/result persistence, allocation release, disconnect/reconnect policy, public server address, or UE travel response yet.
- No provider, paid cloud resource, production secret, deployment, or billing is selected by this change.
- Do not enable the matchmaking worker for production matches until completion/release and recovery behavior are implemented and validated.

