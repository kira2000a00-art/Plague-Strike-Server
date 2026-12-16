# Matchmaking database load benchmark

This benchmark measures PostgreSQL ticket-to-match formation only. It does not
measure HTTP request throughput, Steam/EOS authentication, network latency,
Dedicated Server startup, provider quotas, or end-to-end CCU.

## Safety requirements

The benchmark inserts up to one million synthetic matchmaking tickets and
creates match and roster rows before deleting its own rows. Run it only against
a dedicated disposable PostgreSQL database.

Required safeguards:

- Set `PSZ_BENCHMARK_DATABASE_URL`; the script deliberately does not fall back
  to `DATABASE_URL`.
- The database name must contain `benchmark`, `bench`, or `test`.
- Set `PSZ_BENCHMARK_CONFIRM=DISPOSABLE_DATABASE_ONLY`.
- Do not point it at production, staging, or a database containing real player
  records. It runs all pending migrations in that database.

## Run

Build and run the default 100,000-player database benchmark:

```bash
PSZ_BENCHMARK_DATABASE_URL='postgres://psz:password@127.0.0.1:5432/psz_benchmark' \
PSZ_BENCHMARK_CONFIRM=DISPOSABLE_DATABASE_ONLY \
npm run benchmark:matchmaking
```

Optional parameters:

| Variable | Default | Allowed range | Meaning |
|---|---:|---:|---|
| `PSZ_BENCHMARK_PLAYERS` | 100000 | 1000–1000000, divisible by 10 | Synthetic waiting tickets |
| `PSZ_BENCHMARK_WORKERS` | 4 | 1–32 | Concurrent formation workers |
| `PSZ_BENCHMARK_BATCH_SIZE` | 100 | 1–100 | Maximum matches per worker batch |
| `PSZ_BENCHMARK_POOL_MAX` | max(10, workers × 2) | workers–100 | PostgreSQL pool maximum |

## Interpreting results

The script reports seed time, formation time, formed matches, roster rows,
remaining waiting tickets, matches/second, and players/second. It also reports
the number of matches formed by each worker.

A valid full-formation run should have:

- `matchesFormed = playersSeeded / 10`;
- `rosterPlayers = playersSeeded`;
- `waitingTicketsRemaining = 0`.

If any of these invariants fail, investigate before using throughput numbers.

Run the benchmark with several worker counts and pool sizes on the same
database instance. Record PostgreSQL version, CPU/RAM, storage class, connection
limits, and configuration with every result. Do not compare runs made on
different hardware as if they were controlled comparisons.

This is a database formation benchmark, not proof of 100,000 concurrent players.
End-to-end validation still requires HTTP/authentication load, real Dedicated
Server processes, provider provisioning, regional network tests, and sustained
soak tests.
