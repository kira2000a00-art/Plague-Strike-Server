# Community Agent Migration History Reconciliation Audit

Status: source-only branch audit; no migrations were applied and no database was contacted.
Original branch inventory reviewed: 2026-12-18. Canonical integration comparison added: 2026-12-26.

## 1. Exact migration inventory in reviewed refs

The migration directory was read from GitHub for `main`, `fix/community-agent-owner-api`, `feature/community-agent-control-plane`, `fix/community-agent-auth-rate-limit-order`, and `fix/community-agent-runtime-column-privileges`.

| Version | `main` | `fix/community-agent-owner-api` | `feature/community-agent-control-plane` | `fix/community-agent-auth-rate-limit-order` | `fix/community-agent-runtime-column-privileges` |
|---|---|---|---|---|---|
| 054 | present | present | present | present | present |
| 055 | present | present | present | present | present |
| 056 | present | present | present | present | present |
| 057 | absent | absent | present | absent | absent |
| 058 | absent | absent | present | absent | absent |
| 059–066 | absent | absent | absent | absent | absent |
| 067 | absent | present | absent | present | present |
| 068 | absent | present | absent | present | present |
| 069 | absent | present | absent | present | present |

This table describes only the three inspected refs, not every historical database or uninspected branch. It does not prove that versions 059–066 were never applied elsewhere.

## 2. Confirmed version collision: 057 vs 067

- `feature/community-agent-control-plane:migrations/057_community_agent_owner_command_rate_limit.sql` extends the rate-limit action constraint to include `owner_command`.
- `fix/community-agent-owner-api:migrations/067_community_agent_owner_command_rate_limit.sql` performs the same logical change with the same allowed action set.
- These are duplicate logical changes under different version numbers. Do not invent a third copy or treat them as two separate feature requirements. However, if different target databases have recorded different versions, the canonical migration directory may need to retain both exact historical files so the runner recognizes each ledger. The migration runner uses version, filename and checksum; it does not understand semantic equivalence. Choose the retained history only after inspecting every target ledger.

## 3. Feature present only in the older branch: migration 058

`feature/community-agent-control-plane:migrations/058_community_agent_command_delivery_leases.sql` adds:
- `delivery_lease_expires_at`;
- `delivery_attempts`;
- lease-state consistency check;
- partial index for delivered-command lease expiry;
- recovery of pre-lease delivered commands by making their lease immediately eligible.

This migration is not present in `main` or `fix/community-agent-owner-api`. The older feature branch does contain matching Store logic: `pollCommand` considers an expired delivered lease eligible for redelivery, increments `delivery_attempts`, issues a 30-second lease, and clears lease state on command transitions. Its Store test `src/postgres-community-agent-store.test.ts` exercises no duplicate delivery before expiry, no delivery to a new process generation before expiry, and redelivery after expiry. This is useful code, but it is only on the old feature branch and is not part of the current owner API branch. Before porting, audit all related ACK/result/expiry transitions and test fixtures as one feature. Port only the delivery-lease unit; do not merge the old branch wholesale.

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
5. Reconcile 067 with 057 as one logical change. Preserve the exact file and checksum for every version already recorded in any supported target ledger; if both versions are recorded across environments, keep both historical migration entries but document their semantic duplication. Do not renumber an already-applied migration or edit its SQL/checksum.
6. Keep 068 and 069 provisional until every intervening branch and target ledger is reconciled.
7. Only then assign new monotonic versions for future schema changes, including the installation-parent/child-server topology.
8. Test the resulting migration set against clean PostgreSQL 19 and representative historical ledgers in isolated disposable databases. Never use a shared/production database for this validation.

## 8. Release decision

**Migration work is blocked.** Do not author or apply the installation topology SQL yet. First reconcile the migration ledger and decide whether command delivery leases from 058 are retained. This is independent of, and must precede, the new parent installation / child server schema.


## 7. Additional branch review

The other currently discoverable Community Agent branches, `fix/community-agent-auth-rate-limit-order` and `fix/community-agent-runtime-column-privileges`, have the same 054–056 and 067–069 migration inventory as `fix/community-agent-owner-api`; neither contains 057, 058 or 059–066. This narrows the known branch-level history gap but does not replace inspection of actual database ledgers.

The old feature branch's Go protocol client remains on the incompatible enrollment contract documented in ADR 070. Delivery-lease support and protocol compatibility are separate workstreams: preserve the lease implementation only if its complete Store transition behavior is ported and tested; independently update the Go transport to the current Backend contract and later to the approved installation-scoped protocol.


## 9. Canonical integration comparison (2026-12-26)

The current PR #154 integration line has no SQL migration files 067–072. Files named `070`, `071` and `072` in this branch are architecture documents, not migrations.

The canonical integration already implements the essential command-delivery recovery behavior proposed by old migration 058, using `last_transition_at` and configured `deliveryLeaseSeconds` in `pollCommand()`. Its tests assert the reclaim predicate and 30-second configuration. Do not port old migration 058 or its Store implementation as a duplicate.

The canonical integration migration 065 extends the rate-limit action check for `owner_list` and `owner_update`. It does not currently expose the separate owner command/revoke/rotate handler that consumes `owner_command`; therefore old migration 057 / provisional 067 is not required by current integration routes.

Migrations 068 and 069 on the owner-API branch are still keyed to `community_server_id`. They do not implement the approved installation-parent / multiple-child-server topology. Do not port them as written; redesign enrollment recovery and credential rotation at installation scope together with the parent installation schema.

The owner-API branch is heavily divergent from canonical integration. Port only reviewed contracts and tests, not its branch history. No target database was queried and no migration was applied.
