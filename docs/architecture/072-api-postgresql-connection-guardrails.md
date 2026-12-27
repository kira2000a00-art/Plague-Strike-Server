# API PostgreSQL connection guardrails

The main API pool applies server-side PostgreSQL timeouts to every connection:

- `statement_timeout`: 15 seconds by default; bounds one SQL statement.
- `lock_timeout`: 5 seconds by default; bounds waiting to acquire a lock and must remain below the statement timeout.
- `idle_in_transaction_session_timeout`: 30 seconds by default; terminates sessions left idle inside an open transaction.
- `transaction_timeout`: 45 seconds by default; bounds the total transaction lifetime.

The defaults are configurable through `API_PG_STATEMENT_TIMEOUT_MS`, `API_PG_LOCK_TIMEOUT_MS`, `API_PG_IDLE_IN_TRANSACTION_TIMEOUT_MS`, and `API_PG_TRANSACTION_TIMEOUT_MS`. Values are bounded and cross-validated at startup. The transaction timeout must exceed both the statement and idle-in-transaction timeouts.

The API pool also sets `application_name=psz-api` so database activity can be identified in `pg_stat_activity`. Node's HTTP `requestTimeout` is not treated as a database-operation timeout.

`transaction_timeout` was introduced in PostgreSQL 17, so the API deployment requires PostgreSQL 17 or newer. The inventory worker has the same major-version minimum. The API process does not automatically retry statements terminated by these limits; each store's existing transaction/error handling remains responsible for returning a safe error and rolling back.

The one-shot maintenance CLI uses a 60-second statement timeout, 5-second lock timeout, 30-second idle-transaction timeout, and 90-second transaction timeout. The migration CLI uses a longer 30-minute statement timeout, 15-second lock timeout, 60-second idle-transaction timeout, and 35-minute transaction timeout to accommodate reviewed schema backfills while still failing rather than waiting indefinitely. Both identify their sessions with `application_name` and require PostgreSQL 17+ for `transaction_timeout`.

These settings are operational guardrails, not a substitute for query-plan review, indexes, bounded batches, or monitoring. If a legitimate operation repeatedly reaches a timeout, investigate the query and lock path before increasing limits.
The systemd API unit uses `TimeoutStopSec=210s`, which exceeds the maximum configurable transaction timeout of 180 seconds and leaves time for HTTP shutdown and pool cleanup. If the maximum transaction timeout or shutdown path is changed, keep this ordering intact.
