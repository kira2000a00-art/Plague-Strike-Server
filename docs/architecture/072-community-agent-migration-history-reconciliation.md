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

This table describes only the five inspected refs, not every historical database or uninspected branch. It does not prove that versions 059–066 were never applied elsewhere.

## 2. Branch-local duplicate owner-command change: feature 057 vs owner-API 067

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

## 10. Corrected migration comparison against the current PR #158 base

The branch-local table above must not be confused with the canonical integration branch. The current PR #158 base is `integration/backend-full-with-steam-openid` at `5e755babdf9d2e81a929f55716534a72a0987fcc`. Its exact migration inventory was re-read from GitHub on 2026-12-26:

| Version | Canonical PR #158 base | `feature/community-agent-control-plane` | `fix/community-agent-owner-api` | Meaning |
|---|---|---|---|---|
| 054–056 | present | present | present | Shared baseline |
| 057 | `057_community_agent_pairing_retention.sql` | `057_community_agent_owner_command_rate_limit.sql` | absent | **Hard version collision:** canonical 057 is pairing retention; feature 057 is owner-command rate-limit. Their names and SQL differ. |
| 058 | `058_account_identity_link_challenge_retention.sql` | `058_community_agent_command_delivery_leases.sql` | absent | **Hard version collision:** canonical 058 is account identity challenge retention; feature 058 is Agent command delivery leases. |
| 059–064 | present | absent | absent | Canonical account/server/provider migrations |
| 065 | `065_community_server_owner_listing.sql` | absent | absent | Canonical owner listing and rate-limit actions `owner_list` / `owner_update` |
| 066 | absent | absent | absent | No file in these inspected refs |
| 067–069 | absent | absent | present | Owner-API branch-only migrations; 067 duplicates the feature branch's owner-command rate-limit semantics, while 068/069 are child-server-scoped credential lifecycle/enrollment recovery |

Consequences:

1. The earlier phrase “057 vs 067 duplicate logical changes” is true only when comparing the two feature branches. It does **not** mean canonical integration migration 057 is equivalent to owner-command rate limiting. Canonical 057 is pairing-challenge retention and must remain byte-for-byte unchanged.
2. Feature-branch migrations 057 and 058 cannot be copied into canonical history under those numbers. They collide with already-used canonical versions and have different SQL/checksums. Their required semantics must be assessed independently; command-delivery lease behavior is already implemented in canonical Store logic using `last_transition_at` and `deliveryLeaseSeconds`, so do not port migration 058 as a duplicate.
3. Owner-API migration 067 is not currently needed by canonical integration routes: canonical migration 065 adds `owner_list` and `owner_update`; the current integration does not expose the separate `owner_command` / credential revoke / rotate routes from that branch.
4. Owner-API migrations 068 and 069 are not portable as written: their rotation/enrollment idempotency is keyed to `community_server_id`, and they preserve the old one-credential-per-child model. Re-design these records at Installation scope with the parent schema.
5. The canonical integration directory has no migration 066, but PR #69's separate, unmerged `feat/cosmetic-catalog-foundation-stacked` branch contains `066_server_registration_admission_credential_hash.sql`. Therefore 066 is already claimed by a competing migration proposal in repository history and must not be allocated to Community Agent v2 without an explicit cross-branch/version reconciliation. Before assigning any new number, inspect every supported deployment's read-only `schema_migrations` ledger and all release/tag migration sets. Preserve exact historical SQL and checksums for every applied version.

This correction supersedes any reading of the earlier branch-only inventory as a canonical integration migration list. No target database was queried.

## 11. Additional Community Agent branch inventory (2026-12-26)

A repository branch-list review identified additional Agent-related refs not present in the original five-ref table. Their migration directories were read directly from GitHub:

| Branch | Reviewed branch HEAD | Community/Agent migration inventory |
|---|---|---|
| `audit/migration-registry-2026-12-19` | `d9e091e57cec74d04e1367773e0bde813e979508` | 054–056 only |
| `feature/community-agent-enrollment-bootstrap` | `11e92429e7df9dd1efdcb547061cb3e9cb6c62bb` | canonical 054–064 set; 057 pairing retention and 058 account identity challenge retention |
| `feature/linux-community-agent` | `056623cfe549127d484ab18d564b6ca5595b9f15` | canonical 054–062 set |
| `fix/postgres-community-agent-store-rollback` | `a588ed8a2b33a5625962ae9f930ee7ed163913ec` | 054–056 only |
| `feature/owner-community-server-list-integration` | `e0f9d6e35dae8027505fba82c12c8330e5d00566` | canonical 054–065 set; exact same migration blobs as the current integration base |
| `integration/backend-full-with-steam-openid` | `5e755babdf9d2e81a929f55716534a72a0987fcc` | canonical 054–065 set |

The reviewed branch set therefore confirms two separate histories:
- The canonical line from Agent bootstrap/owner-list integration uses 054–065 with 057/058 as pairing/account-challenge retention.
- The older control-plane feature line uses alternate 057/058 SQL for owner-command rate limiting and command-delivery leases; the owner-API family instead carries those owner-command semantics as 067 plus child-scoped 068/069.

This inventory is broader than the initial five-ref snapshot, but it still does not prove which migrations were applied to any Render or other deployment database. Git branch content cannot substitute for a read-only `schema_migrations` ledger from each supported environment.



## 12. PR #69 migration range and additional version collision (2026-12-26)

PR [#69](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/69) is still open and Draft. Its reviewed head is `490556fed297b49f65cff2239f13e5ba73bf28db`; its changed-file list includes migrations 046–066.

Important findings:

- PR #69 carries the cosmetic/inventory chain 046–065. The current canonical integration line has no 046–053 prerequisites, while migration 054 is shared with the canonical line. As recorded in the legacy baseline runbook, canonical 054 is therefore an orphaned partial inventory feature in this integration snapshot; it does not prove that the full inventory domain is integrated or deployable.
- PR #69's 055–065 files belong to the inventory feature chain and collide by version with canonical Community Agent, account-retention, server-maintenance, provider-operation, and owner-listing migrations. Do not copy these SQL files into the canonical line by numeric filename.
- PR #69 also contains `066_server_registration_admission_credential_hash.sql`, which adds a nullable credential-hash column and a format check to `server_registration_outbox`. This is a distinct proposal from the planned Community Agent installation schema. Although 066 is absent from the current canonical integration directory, it is not globally unused in the repository's active PR history.
- PR #69's 066 is not evidence that it has been applied anywhere: the PR is unmerged, and no target deployment ledger was available. It is nevertheless a hard branch-level allocation conflict that must be resolved before assigning 066 to another feature.
- PR #69's own validation history contains repeated CI failures and pre-runner failures; its PR description explicitly does not claim a passing current-head validation. Do not treat its migration chain as verified or production-ready.

Updated migration-number rule: **no version from 046–066 is available for Community Agent v2 allocation based solely on the canonical integration directory.** First reconcile the competing PR histories, exact SQL checksums, release tags, and every supported target database ledger. If PR #69 is abandoned, close it or explicitly supersede its migration proposal before reusing any contested number; do not infer abandonment from age or Draft status.

This is a static GitHub branch/PR audit. No SQL was run against PR #69's migrations, no migration was applied, and no database state was inferred from the branch contents.


## 13. Static SQL and test-coverage review of PR #69 migrations 046–066 (2026-12-26)

Reviewed the exact PR #69 head `490556fed297b49f65cff2239f13e5ba73bf28db`, all migration files 046–066, the migration runner, inventory Store, runtime-role grants, and the PostgreSQL inventory/identity tests. This was source inspection only; no migration was executed against PostgreSQL during this review.

### Dependency and transaction shape

- 046 creates the category dictionary and appearance-only catalog; 047 depends on the existing `accounts` table and adds owned-item/event projections; 048 adds the idempotency operation ledger.
- 049 makes event and operation ledgers append-only. 050/060 serialize grants against definition and category deactivation. 051–055 add deferred event/operation consistency and immutable identity/provenance constraints.
- 056 disables purchase-origin rows at the database constraint layer. 057/062 protect Steam unlink; 061 blocks PSZ lifecycle mutation of Steam-owned projections. 063 serializes Steam projection insertion against unlink by locking the canonical account row; 065 checks legacy projections fail-closed. 064 changes deferred integrity trigger functions to SECURITY DEFINER with a fixed search path.
- The migration runner applies each migration and its `schema_migrations` record in one transaction under a session advisory lock. This is a code-path property; it was not exercised against a live target database here.

### Test evidence found in source

- Inventory tests apply the inventory migration chain through 064 and cover ownership constraints, grant idempotency, catalog/definition deactivation locking, append-only behavior, invalid purchase inserts, identity/provenance immutability, and deferred event/payload consistency.
- Steam identity integration tests cover both lock orderings for provider import versus unlink, rejection of imports after unlink, blocking unlink when Steam-owned inventory exists, and fail-closed validation of legacy orphan projections.
- Event-version migration tests cover a valid multi-transition history and rejection of a future-dated orphan event through the fail-closed count check.
- Migration 066 has adjacent server-registration Store tests that assert the hash is persisted as lowercase 64-hex and is used in registration processing; the PR also includes runtime-role privilege checks for the column.

### Remaining validation gaps / deployment gates

- Migration 056's `VALIDATE CONSTRAINT` intentionally aborts if any pre-existing row has `origin='purchase'`. Tests prove new purchase inserts are rejected, but the reviewed tests do not demonstrate the migration against a pre-existing purchase row. Before rollout, run a read-only count/report for such rows and prepare an explicit disposition; do not delete or rewrite ownership history automatically.
- Migration 058's tests prove valid history reconstruction and one orphan/count-mismatch failure. They do not exhaustively demonstrate every fail-closed branch for non-monotonic timestamps, inconsistent intermediate state transitions, or a final event state differing from the item projection. Add focused disposable-PostgreSQL tests before treating all historical backfill cases as verified.
- The reviewed PR description and latest Actions record do not establish a passing current-head CI run. The PostgreSQL tests are conditional on `DATABASE_URL`; source presence is not proof they executed.
- Migration 066 is a separate registration-outbox credential-hash proposal, not Community Agent schema. It must remain separately tracked and its version collision resolved before any canonical migration numbering is allocated.

### Review conclusion

The source shows a deliberate, largely fail-closed inventory model with narrowly scoped grant-worker privileges and explicit Steam unlink/import serialization. This review does **not** certify migrations 046–066 as production-ready: there is no passing current-head CI evidence, no clean PostgreSQL 19 migration-chain run established here, and no target deployment ledger. PR #69 remains an unmerged Draft and its migrations must not be copied into the canonical Community Agent line by filename/version.


## 14. Migration 056 legacy purchase-row failure scenario (2026-12-26)

Re-opened the exact PR #69 migration and test source after the section 13 review.

Migration `056_disable_unverified_purchase_inventory_grants.sql` performs two operations:

1. Adds `player_inventory_items_purchase_origin_disabled` as `CHECK (origin <> 'purchase') NOT VALID`.
2. Immediately runs `VALIDATE CONSTRAINT`.

The existing PostgreSQL inventory Store test applies migration 056 before inserting its fixture rows, then verifies that a new direct `origin='purchase'` insert fails with SQLSTATE `23514`. This proves post-migration enforcement only. It does not prove the behavior when a legacy purchase-origin row already exists at migration time.

### Required regression test

Add a disposable-PostgreSQL integration test using a unique temporary schema:

- Create the minimum `player_inventory_items` shape required by migration 056, including an existing row with `origin='purchase'`.
- Begin an explicit transaction on one checked-out PoolClient.
- Execute the actual migration SQL with only its schema qualification redirected to the temporary schema.
- Assert that validation fails with check-violation SQLSTATE `23514`.
- Roll back using the same PoolClient.
- Assert that the pre-existing purchase row remains unchanged and that the newly added constraint is absent after rollback.
- In a separate clean temporary schema, execute the migration in a transaction with no purchase-origin rows; assert it commits and a subsequent purchase-origin insert fails with `23514`.
- Always clean up schemas through an admin connection in `finally`; never use the connected Render database for this test.

This test must exercise the same transaction boundary as `runMigrations`, which applies each migration and its migration-ledger insert in one transaction. A test that executes the migration as an unwrapped multi-statement query would not establish rollback atomicity.

### Operational preflight before any real rollout

Even after the regression test passes, rollout requires a read-only preflight on the actual target database:

```sql
SELECT count(*) AS purchase_origin_rows
FROM public.player_inventory_items
WHERE origin = 'purchase';
```

If the count is non-zero, stop. Do not delete rows, rewrite provenance, or mark migration 056 applied. The product/commerce owner must define a reviewed disposition for historical rows first. The Render database inspected in this audit has no application tables and is not an eligible target for this preflight.

No code or migration was changed in PR #69 during this review. This section records the exact missing test and safe acceptance criteria; CI has not run this proposed test.
