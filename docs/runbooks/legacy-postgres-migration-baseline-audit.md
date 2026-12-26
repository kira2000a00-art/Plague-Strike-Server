# Legacy PostgreSQL migration-baseline audit

## Purpose

This is a **read-only evidence-gathering procedure** for a database that may predate the repository's current migration ledger. It does not establish a baseline, modify schema, insert migration history, or authorize deployment.

Run only after a separate change approval, using a dedicated PostgreSQL role with read-only access. Do not use the migration-owner or application-owner credentials for this audit.

## Current repository migration inventory

At source head `95a8b901d8780f66dda60db4bd0d15e2dafc18dd`, the repository contains 45 migration files:

- `001`–`032`: present (32 files);
- `033`–`053`: no migration files present (21-number gap);
- `054`–`065`: present (12 files);
- `066`–`072`: no migration files present (7-number gap);
- `073`: present (1 file).

The gaps are an observed repository fact, **not proof of missing migrations**. Their historical meaning has not been established. The same gaps were present on `main` and on the integration base branch when inspected. Do not create placeholder migrations or assume the numbers were never used.

The current migration runner rejects any version recorded in `schema_migrations` for which no matching SQL file exists in the checked-out release. Therefore, an existing database with applied versions in either gap requires historical evidence and an explicit compatibility decision before this release can proceed.

## Collect evidence without changing the database

Use a read-only database role and run the included SQL inventory:

```sh
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 \
  --file ops/postgres/legacy-baseline-audit.sql
```

The script starts a read-only transaction and rolls it back. It reports:

- database identity, server version and read-only transaction state;
- installed extensions;
- user relations and their owners;
- column definitions and defaults;
- constraints and validation state;
- indexes;
- non-internal triggers;
- user-defined functions and security-definer settings;
- the migration ledger, if it exists.

It does not select application table rows or attempt to estimate row counts. Protect the captured output as infrastructure metadata. Never paste connection strings, passwords, private keys or credential values into an issue or chat.

## Required comparison

For each database under review:

1. Record the exact database server version, database name, audit role and audit timestamp.
2. Preserve the complete read-only inventory output and the exact Git commit used for comparison.
3. If `public.schema_migrations` exists, compare every recorded `version`, `name` and SHA-256 `checksum` against the exact SQL files in that release.
4. Identify ledger versions that have no corresponding file. Do not discard or rewrite those records.
5. Identify repository migrations that are pending according to the ledger, then verify their expected preconditions against the actual schema.
6. Compare relation columns, defaults, constraints, indexes, triggers and functions with the schema expected after each candidate migration. Object names alone are insufficient evidence.
7. Investigate the `033`–`053` and `066`–`072` history using prior release tags, deployment records, backups, CI artifacts and database change records. The current repository tree alone cannot explain those gaps.
8. Have a second reviewer approve the resulting migration-to-schema mapping and any adoption plan.

## Baseline decision rules

- **Ledger absent + no application relations:** this may be a genuinely empty database. Confirm extensions, schemas, roles and ownership before classifying it as fresh.
- **Ledger absent + application relations present:** the current migration runner must refuse. Do not execute `migrate up`.
- **Ledger present + unknown recorded version:** stop. Recover the exact historical migration file or establish an explicitly reviewed compatibility plan; do not delete the ledger row.
- **Ledger present + checksum/name mismatch:** stop. Never edit an applied migration or overwrite its checksum to make status green.
- **Ledger present + repository migration pending:** do not assume it is safe merely because the ledger says it is pending. Verify preconditions and data effects first.
- **Schema resembles a later migration but the ledger does not record it:** do not mark it applied based on resemblance. Verify exact historical execution evidence and resulting object/data state.

A baseline adoption procedure, if eventually required, must be a separate reviewed change with explicit evidence, exact migration versions and checksums, backup/restore proof, and a tested rollback/recovery plan. This runbook intentionally does not provide an automatic baseline-writing command.


## Historical numbering and parallel change proposals

Repository and pull-request history now explains several of the apparent gaps. The following are **proposed changes on separate, unmerged branches**, not migrations present in this release and not evidence that any target database applied them.

### Versions 033–045

- **033 is contested by several independent proposals:** PR [#32](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/32) proposes a matchmaking-roster lookup index; PR [#40](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/40) includes allocation/capacity-planner indexes (033–035); PR [#126](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/126) proposes recovery-shard lease tables; PR [#71](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/71) proposed the Containment playlist rename but was closed as a Draft. These are different SQL changes and cannot share one migration version.
- **036–037:** PR [#46](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/46) proposes provider metadata scrubbing; PR [#51](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/51) proposes provisioning rate limits.
- **038–041:** PRs [#55](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/55) and [#59](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/59) contain provider provisioning recovery/audit changes. PR [#69](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/69) carries a stacked branch with migration files 038–041 as well.
- **042–045:** PRs [#63](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/63), [#64](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/64), [#65](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/65) and [#66](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/66) are the staged idempotency and match-formation work. The cosmetic-catalog stack in PR #69 also contains 042–045.

### Versions 046–066 and direct collisions

PR [#69](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/69) carries a long cosmetic/inventory branch with migration files 046–066. That branch is stacked on a separate parent chain and is not integrated into the current release branch. It directly conflicts with migrations already selected by the current integration line:

- Version **054** is the same inventory transition-cardinality migration in both the current integration line and PR #69; it is not a version collision. However, the current integration tree does not contain PR #69's prerequisite inventory migrations 046–053. The 054 function definition therefore exists without the inventory schema/function chain it was designed to extend. Treat it as an orphaned partial feature, not evidence that inventory support is integrated or usable. Do not add 046–053 automatically: review the complete inventory service, role grants, tests, deployment and product scope first.
- Version **055** is Community Agent control-plane schema in the current integration line, but inventory provenance immutability in PR #69.
- Version **056** is Community Agent fencing/rate limits in the current integration line, but inventory purchase-origin restrictions in PR #69.
- Version **057** is Community Agent pairing retention in the current integration line, but Steam inventory unlink protection in PR #69; PR [#145](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/145) separately proposes Containment playlist migration 057.
- Versions **058–064** also have different inventory proposals in PR #69 versus account-challenge retention, server maintenance and provider-operation changes in the current integration line.
- Version **065** is owner-scoped Community Server listing in PR [#147](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/147) and the current combined PR #154; it is Steam-inventory validation in PR #69; it is server-process credential rotation in the expired-match performance branches PRs #111/#112.
- Version **066** is server-registration credential-hash work in PR #69, but expired-match inspection indexes in PRs [#111](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/111) and [#112](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/112). Those two PRs themselves propose different filenames for the same version.

The exact file lists were inspected from the PR head trees. These collisions demonstrate that the gaps are partly a consequence of parallel, stacked development branches assigning versions independently. They are not a safe sequence to combine mechanically.





### PR #69 inventory/cosmetic subsystem assessment

PR [#69](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/69) contains a contiguous migration chain `046–065` for a cosmetic definition catalog and PSZ-owned inventory ledger. The current integration branch contains only migration `054_player_inventory_transition_cardinality.sql` from that chain; it does not contain migrations `046–053` or `055–065`. Migration 054 therefore cannot be applied safely as a standalone inventory feature migration: its function references `player_inventory_items` and `player_inventory_events`, which are created by migration 047, and its preceding integrity contract is established by migrations 051–053.

The source branch also contains a dedicated HMAC-authenticated, loopback-only inventory command worker, a separate PostgreSQL runtime role, systemd templates, and tests. The documented runtime policy is deliberately grant-only for PSZ origins `reward`, `case`, and `compensation`; purchase grants are disabled pending verified commerce. The worker does not implement Steam inventory import/reconciliation, client-facing inventory reads, Steam Community Market trading, Apple/Google purchase verification, or an enabled administrative revoke flow. `steam_market_eligible` is catalog metadata only. The architecture documentation explicitly says that DB roles/systemd credentials are templates and require operator-controlled staging setup before enabling; no deployed inventory worker or production database grants are evidenced here.

PR #69 is open Draft and its latest observed CI run `50115681389` completed with conclusion `failure` at head `490556fed297b49f65cff2239f13e5ba73bf28db`. The job-log endpoint was unavailable during this review, so the failure cause is not established. Do not cherry-pick the subsystem into the current integration branch or describe it as production-ready until its CI failure is diagnosed, the full migration chain and runtime-role verifier are reviewed together, and the product scope is explicitly approved.

### Expired-match index proposals in PRs #111 and #112

Both PRs replace the existing `matchmaking_matches_active_lease_idx` created by migration 030, and both add two partial expiry indexes. Their proposed second key differs:

- PR [#111](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/111) uses `recovery_scan_id` after each expiry timestamp.
- PR [#112](https://github.com/kira2000a00-art/Plague-Strike-Server/pull/112) uses `match_id` after each expiry timestamp.

The current recovery store has two distinct query shapes: the inspection query filters expired in-progress/allocated matches and orders by `COALESCE(lease_expires_at, allocation_expires_at), match_id`; the bounded cursor claim query filters the same states within a `recovery_scan_id` window and orders by `recovery_scan_id`. Neither proposal has been shown by the repository evidence reviewed here to be optimal for both paths. Do not choose one by filename or index-column intuition. Before adopting either, preserve the existing index until its other consumers are checked, then compare both candidate designs against both real query shapes using representative disposable PostgreSQL 19 data and `EXPLAIN (ANALYZE, BUFFERS)`. The benchmark must include write overhead and index size, not only read latency.

### Versions 067–072

The PR searches performed for this audit did not identify a migration file or specific proposal for versions 067–072. This is a bounded search result, not proof that no private branch, deleted commit, backup, or database ever used those versions. Keep their historical status **unresolved** until the full Git history and deployment records are checked.

### Integration rule

Do not cherry-pick or merge a migration-bearing PR solely because its number fills a gap. Before integrating any such branch, rebase it onto the selected integration line, assign a unique version to each accepted migration, inspect its SQL and dependencies, update all tests/fixtures/docs that refer to the version, and verify the final complete migration directory has unique numeric prefixes. Never rename or edit a migration that may already have been applied to a real database; if there is any chance it was applied, preserve its original filename/checksum and create a new forward migration instead.

## Current status

- No target production database has been inspected through this runbook.
- No baseline has been created.
- No migration history has been inserted, deleted or modified.
- No production migration or deployment is authorized by this document.
