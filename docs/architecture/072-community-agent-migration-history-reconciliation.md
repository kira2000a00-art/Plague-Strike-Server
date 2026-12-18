# Community Agent Migration History Reconciliation Audit

Status: source-only branch audit; no migrations were applied and no database was contacted.
Reviewed date: 2026-12-18.

## 1. Exact migration inventory in reviewed refs

The migration directory was read from GitHub for `main`, `fix/community-agent-owner-api`, and `feature/community-agent-control-plane`.

| Version | `main` | `fix/community-agent-owner-api` | `feature/community-agent-control-plane` |
|---|---|---|---|
| 054 | present | present | present |
| 055 | present | present | present |
| 056 | present | present | present |
| 057 | absent | absent | present |
| 058 | absent | absent | present |
| 059–066 | absent | absent | absent in these reviewed refs |
| 067 | absent | present | absent |
| 068 | absent | present | absent |
| 069 | absent | present | absent |

This table describes only the three inspected refs, not every historical database or uninspected branch. It does not prove that versions 059–066 were never applied elsewhere.

## 2. Confirmed version collision: 057 vs 067

- `feature/community-agent-control-plane:migrations/057_community_agent_owner_command_rate_limit.sql` extends the rate-limit action constraint to include `owner_command`.
- `fix/community-agent-owner-api:migrations/067_community_agent_owner_command_rate_limit.sql` performs the same logical change with the same allowed action set.
- These are duplicate logical migrations under different version numbers. They must not both be shipped as independent migrations. The canonical version must be chosen only after inspecting deployed migration ledgers and reconciling branch history.

## 3. Feature present only in the older branch: migration 058

`feature/community-agent-control-plane:migrations/058_community_agent_command_delivery_leases.sql` adds:
- `delivery_lease_expires_at`;
- `delivery_attempts`;
- lease-state consistency check;
- partial index for delivered-command lease expiry;
- recovery of pre-lease delivered commands by making their lease immediately eligible.

This migration is not present in `main` or `fix/community-agent-owner-api`. It is not safe to infer that the delivery-lease feature is already in the current owner API branch. Before deciding whether to port it, inspect the old branch's matching Store code and tests, then port only the feature as a reviewed unit. Do not merge the old branch wholesale.

## 4. Migration runner makes unknown historical versions a hard blocker

`src/migrate.ts` loads every migration file present in the checked-out branch. `src/migration-runner.ts` reads `public.schema_migrations` and refuses to continue when the database contains an applied version that is absent from the checked-out migration set:

`Database contains unknown migration version <version>; refusing to continue.`

Therefore, if a target database has version 057 or 058 recorded from the older feature branch, running migration status/plan/up from `main` or `fix/community-agent-owner-api` will fail closed until the canonical migration history includes those versions (or an explicit, reviewed reconciliation mechanism is introduced). The existence of migration 067 does not automatically satisfy a recorded version 057: the migration runner keys history by version and validates both name and SQL checksum.

The runner also rejects duplicate version numbers and checksum/name drift. It sorts filenames lexically by zero-padded version and applies each pending migration in its own transaction under an advisory lock.

## 5. Required reconciliation procedure

1. Inventory every accessible branch and release/tag that has carried Community Agent migrations; preserve exact SQL blobs and commit SHAs.
2. Obtain read-only `schema_migrations` snapshots from each real target environment when such environments exist. No database was queried in this audit.
3. Determine whether 057 was ever applied and whether its SQL checksum/name matches the 057 blob from the feature branch.
4. Determine whether 058 was applied; if yes, retain its exact migration file and matching Store behavior/tests in the canonical branch.
5. Reconcile 067 with 057 as one logical migration. Do not renumber an already-applied migration or edit its SQL/checksum.
6. Keep 068 and 069 provisional until every intervening branch and target ledger is reconciled.
7. Only then assign new monotonic versions for future schema changes, including the installation-parent/child-server topology.
8. Test the resulting migration set against clean PostgreSQL 19 and representative historical ledgers in isolated disposable databases. Never use a shared/production database for this validation.

## 6. Release decision

**Migration work is blocked.** Do not author or apply the installation topology SQL yet. First reconcile the migration ledger and decide whether command delivery leases from 058 are retained. This is independent of, and must precede, the new parent installation / child server schema.
