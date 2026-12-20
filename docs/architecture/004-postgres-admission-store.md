# PostgreSQL admission store

**Status:** SQL migration, \`pg\` adapter, and real PostgreSQL concurrency tests added. CI uses a disposable PostgreSQL 19 service. This is not a production database deployment.

## Selected implementation

- Driver: \`pg\` (node-postgres) 8.x, with \`@types/pg\` for TypeScript.
- The adapter accepts an injected \`pg.Pool\`; it does not create a global connection or choose a hosting provider.
- Every admission attempt uses one checked-out client and one transaction (\`BEGIN\` / \`COMMIT\` / \`ROLLBACK\`).
- Reservation expiry is checked using the PostgreSQL clock (\`clock_timestamp()\`), not a timestamp supplied by a game server.
- All query values are parameterized.

## Data model

\`migrations/001_admission_store.sql\` creates:

- \`admission_reservations\`: one reservation, bound to account, match, server instance, state and expiry.
- \`consumed_admission_grants\`: globally unique \`jti\` primary key and unique reservation foreign key; stores grant expiry for future retention/cleanup policy.
- Indexes for reserved-reservation expiry and consumed-grant expiry.

The unique \`jti\` constraint prevents a ticket from being accepted twice across processes. The unique reservation constraint enforces one admission grant per reservation. If reconnects are needed, they must use a new reservation or a separately designed session-lease flow.

## Atomic consume flow

1. Begin a transaction on one PostgreSQL client.
2. Conditionally update the exact reservation only if account, match, server, status=\`reserved\`, and \`expires_at > clock_timestamp()\` all match.
3. If no row updates, inspect the existing row and return mismatch, expired, or already-consumed without mutation.
4. Insert the \`jti\` with its reservation and identity binding. A unique conflict rolls back the reservation update and returns \`already_consumed\`.
5. Commit only after both state changes succeed. Any unexpected database error rolls back and propagates to the admission service, which fails closed.

## Tests

GitHub Actions starts an ephemeral PostgreSQL 19 service. The integration test creates an isolated random schema and verifies:

- two concurrent attempts against the same reservation: exactly one succeeds;
- a previously consumed \`jti\` cannot consume a different reservation, and the second reservation remains \`reserved\` after rollback;
- account mismatch does not mutate the reservation;
- expired reservation is rejected.

The integration test is skipped when \`DATABASE_URL\` is not configured, so a plain local \`npm test\` without PostgreSQL does not pretend to test database concurrency.

## Operational limitations

- No production database provider, credentials, TLS policy, backups, failover, monitoring, migrations runner, or deployment has been configured.
- The migration is an initial schema, not yet a versioned migration framework.
- \`consumed_admission_grants\` has an expiry index but no cleanup job. Retention must only remove records after the JWT can no longer pass verifier time checks, including configured clock tolerance.
- Reservation creation/cancellation endpoints and allocation workflow are not implemented.
- This does not complete Steam/EOS authentication or UE 5.8 Dedicated Server integration.

## References

- node-postgres transactions: https://node-postgres.com/features/transactions
- node-postgres parameterized queries: https://node-postgres.com/features/queries
- PostgreSQL \`INSERT ... ON CONFLICT\`: https://www.postgresql.org/docs/current/sql-insert.html
- PostgreSQL transaction isolation: https://www.postgresql.org/docs/current/transaction-iso.html
