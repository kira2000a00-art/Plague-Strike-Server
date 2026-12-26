# Migration Registry — audit snapshot 2026-12-19

## Scope and confidence

This registry compares the migration files present in `main`, migration paths in open PR patches, and migration files in identified branches without an open PR.

It is a repository-level inventory, **not** a statement about which migrations have actually been applied to any PostgreSQL database. The applied state can only be established by inspecting each target database's `schema_migrations` table.

No migration file, schema, or production database was changed as part of this audit.

## Current main

`main` contains 35 migration files:

- `001` through `032`
- `054_player_inventory_transition_cardinality.sql`
- `055_community_agent_control_plane.sql`
- `056_community_agent_fencing_and_rate_limits.sql`

The migration runner in `src/migration-runner.ts`:
- rejects duplicate migration version numbers;
- sorts migrations by version;
- refuses to continue if the database has an applied version missing from the checked-out migration set;
- refuses to continue if an applied migration's filename or SHA-256 checksum differs.

Consequently, version reuse, renaming, or editing an already-applied migration is unsafe.

## Version registry for 033–069

| Version | Candidate file / change | Source | Status / action |
|---|---|---|---|
| 033 | `033_matchmaking_roster_account_lookup.sql` | PR #32 | Conflicts with two other 033 candidates. |
| 033 | `033_rename_official_playlist_to_containment.sql` | PR #74 / `feat/containment-official-competitive` | Conflicts with other 033 candidates. Preserve the `containment` intent only after checking current design and migration history. |
| 033 | `033_idempotent_match_allocation_failure_outcomes.sql` | `fix/idempotent-trusted-match-allocation` | Conflicts with other 033 candidates. |
| 034 | `034_capacity_planner_match_indexes.sql` | PR #36 | Candidate; branch is stale relative to current main and needs rebase/retest. |
| 035 | `035_match_allocation_capacity_lookup.sql` | PR #40 | Candidate; branch is stale relative to current main and needs rebase/retest. |
| 036 | No candidate identified | — | Unassigned in this snapshot; do not assume it is safe to use until all refs/history and deployed DBs are checked. |
| 037 | `037_provider_provisioning_rate_limit_indexes.sql` | PR #51 | Candidate. |
| 038 | `038_provider_provisioning_resource_outcome.sql` | PRs #52, #58, #59 | Same blob SHA observed across the checked branches; treat as one migration, not three. |
| 039 | `039_provider_operation_admin_audit.sql` | PRs #54, #55, #59 | Same blob SHA observed across the checked branches; treat as one migration. |
| 040 | `040_provider_provisioning_admin_audit.sql` | PRs #55, #59 | Same blob SHA observed across the checked branches; treat as one migration. |
| 041 | `041_provider_operation_failure_attempts.sql` | PR #59 | Candidate. |
| 042 | `042_idempotent_match_claim_requests.sql` | PR #64 | Candidate; stacked dependency chain. |
| 043 | `043_bounded_match_claim_request_retention.sql` | PR #64 | Candidate; stacked dependency chain. |
| 044 | `044_idempotent_match_allocation_failure_outcomes.sql` | PR #65 | Candidate; stacked on #64. |
| 045 | `045_parallel_matchmaking_formation.sql` | PR #66 | Candidate; stacked on #65. |
| 046 | `046_cosmetic_definitions.sql` | PR #69 stack | Cosmetic catalog work; product scope needs approval. |
| 047 | `047_player_inventory_ownership.sql` | PR #69 stack | Same scope; review before integration. |
| 048 | `048_player_inventory_operations.sql` | PR #69 stack | Same scope; review before integration. |
| 049 | `049_player_inventory_append_only_ledgers.sql` | PR #69 stack | Same scope; review before integration. |
| 050 | `050_inventory_catalog_activation_lock.sql` | PR #69 stack | Same scope; review before integration. |
| 051 | `051_player_inventory_state_event_guard.sql` | PR #69 stack | Same scope; review before integration. |
| 052 | `052_player_inventory_grant_consistency.sql` | PR #69 stack | Same scope; review before integration. |
| 053 | `053_player_inventory_payload_consistency.sql` | PR #69 stack | Same scope; review before integration. |
| 054 | `054_player_inventory_transition_cardinality.sql` | `main` and PR #69 stack | **Critical checksum conflict:** same filename, different blob SHA/content. Do not replace or merge the PR version over main. |
| 055 | `055_community_agent_control_plane.sql` | `main` / Community Agent branches | Current main version. |
| 055 | `055_player_inventory_identity_immutability.sql` | PR #69 stack | **Version collision** with main 055; different filename and purpose. |
| 056 | `056_community_agent_fencing_and_rate_limits.sql` | `main` / Community Agent branches | Current main version. |
| 056 | `056_disable_unverified_purchase_inventory_grants.sql` | PR #69 stack | **Version collision** with main 056; different filename and purpose. |
| 057 | `057_steam_inventory_unlink_guard.sql` | PR #69 stack | Conflicts with Community Agent branch's 057 purpose/version. |
| 058 | `058_inventory_event_versioning.sql` | PR #69 stack | Conflicts with Community Agent branch's 058 purpose/version. |
| 059 | `059_restrict_inventory_worker_insert_authority.sql` | PR #69 stack | Candidate only if cosmetic/inventory scope is approved. |
| 060 | `060_lock_active_cosmetic_category.sql` | PR #69 stack | Candidate only if cosmetic/inventory scope is approved. |
| 061 | `061_restrict_steam_inventory_lifecycle_mutation.sql` | PR #69 stack | Candidate only if cosmetic/inventory scope is approved. |
| 062 | `062_guard_steam_identity_delete_with_inventory.sql` | PR #69 stack | Candidate only if cosmetic/inventory scope is approved. |
| 063 | `063_require_steam_identity_for_provider_inventory.sql` | PR #69 stack | Candidate only if cosmetic/inventory scope is approved. |
| 064 | `064_secure_inventory_integrity_trigger_functions.sql` | PR #69 stack | Candidate only if cosmetic/inventory scope is approved. |
| 065 | `065_validate_existing_steam_inventory_identity.sql` | PR #69 stack | Candidate only if cosmetic/inventory scope is approved. |
| 066 | `066_server_registration_admission_credential_hash.sql` | PR #69 stack | Separate server-registration concern embedded in the cosmetic stack; review independently. |
| 067 | `067_community_agent_owner_command_rate_limit.sql` | `fix/community-agent-owner-api`, `fix/community-agent-runtime-column-privileges`, `fix/community-agent-auth-rate-limit-order` | Orphan/branch-only candidate; not in main or an open PR patch in this snapshot. |
| 068 | `068_community_agent_credential_lifecycle.sql` | Same Community Agent branches | Orphan/branch-only candidate. |
| 069 | `069_community_agent_enrollment_recovery.sql` | Same Community Agent branches | Orphan/branch-only candidate. |

## Important findings

1. **033 is assigned three different ways.** The roster index, playlist rename, and allocation failure outcome migrations cannot all be installed under version 033.
2. **054 has a same-name, different-content conflict.** The PR #69 stack's version of `054_player_inventory_transition_cardinality.sql` is not byte-identical to main's file. The migration runner's checksum validation will reject a replacement if main's version has already been applied.
3. **055 and 056 collide across product areas.** Main uses these versions for Community Agent; the cosmetic stack uses them for inventory/Steam changes.
4. **057 and 058 are also claimed by both the cosmetic stack and Community Agent branches**, for different migration purposes.
5. PR #69 is a stacked cosmetic/inventory branch and should not be merged wholesale. Its gameplay/economy scope requires a separate product decision; the embedded migration 066 should be reviewed independently.
6. PR #59 contains the consolidated provisioning migrations 038–041. The identical 038/039/040 files in component PRs should not be applied twice.
7. PRs #64–#66 form a dependency chain. Their migrations 042–045 should be reviewed and tested as a chain, not cherry-picked independently.
8. Community Agent migrations 067–069 exist only in identified branches at this snapshot. The owner API and runtime privilege branches are divergent; compare their actual code and tests before selecting a source.
9. The migration runner rejects unknown already-applied versions. Before integrating any candidate, inspect `schema_migrations` in every database that may have been migrated from a non-main branch.

## Safe integration rules

- Never rewrite an applied migration.
- Never reuse a migration version for a different SQL file.
- If a candidate migration has not been applied anywhere, assign it a unique, unused version in the chosen canonical sequence and update its migration descriptor consistently.
- If a conflicting version has already been applied to any database, do not simply renumber or delete it. Design a forward-only reconciliation migration and explicitly handle that database's recorded history.
- Rebase each selected PR/branch onto current main, resolve code dependencies, run the full CI suite, and inspect migration checksums before merging.
- Keep product-rejected or undecided gameplay/cosmetic scope out of the backend migration sequence.

## Not yet verified

- Whether any migration from 033–069 has been applied to an external PostgreSQL database.
- Whether all 92 refs and the complete Git history have been exhaustively scanned for other migration files or removed migration history.
- Whether PR #69's entire stacked chain is still required or partially superseded.
- Whether Community Agent migrations 067–069 are compatible with the current main schema and permissions.

**Snapshot base:** `main` at `d6df4ed51b2f29f36efe818c7e4d3dbea68bf59f`.

## Automated guard added on the audit branch

The audit branch adds `scripts/check-migration-versions.mjs`, exposed as `npm run check:migrations` and invoked by `.github/workflows/ci.yml`. It fails CI if a SQL migration has an invalid filename or if two migration files claim the same numeric version. This catches collisions when conflicting candidate migrations are proposed together.

This check validates repository filenames only. It does **not** establish which migrations were applied to any external database, validate SQL semantics, or make renumbering safe for an existing database. Those require database-history inspection and migration-specific review.


## Follow-up audit — 2026-12-26

This section records a later read-only comparison of current main, the integration line used by PR #154, and the relevant open/closed PR branches. It supplements rather than rewrites the 2026-12-19 snapshot above.

### Current refs and verification

- Current main commit observed during this follow-up: 04da1c6a6df0c30056512924701aff6dd377946d.
- Current main migration directory contains 35 files: 001–032, 054, 055, and 056.
- The integration branch integration/backend-pr95-plus-directory-containment contains 45 migration files: 001–032, 054–065, and 073. Its files 054, 055, and 056 have the same Git blob SHAs as current main.
- PR #154 remains open and Draft at HEAD 5e755babdf9d2e81a929f55716534a72a0987fcc. Actions run [#51877146898](https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/51877146898) completed successfully for that exact SHA; both verify and linux-community-agent succeeded. This is CI evidence only, not a production deployment or database migration.
- PR #69 remains open and Draft at HEAD 490556fed297b49f65cff2239f13e5ba73bf28db. Its latest discovered pull-request run [#50115681389](https://github.com/kira2000a00-art/Plague-Strike-Server/actions/runs/50115681389) failed. GitHub returned BlobNotFound when its job log was requested, and the job-step endpoint returned no steps; the failure cause is therefore not established.
- No external PostgreSQL database was inspected. The applied migration ledger on every deployed or operator-managed database remains unknown.

### Updated version conflict register

| Version | Current integration/main use | Other candidate(s) | Assessment |
|---|---|---|---|
| 033 | No file in current main or PR #154 integration line | PR #32 roster lookup; PR #74 playlist rename; PR #63 allocation failure outcomes; PR #126 recovery shard leases | Four competing candidates. PR #126 adds a fourth claimant. Do not choose a version by availability alone. |
| 054 | 054_player_inventory_transition_cardinality.sql in main and integration; blob SHA 75bac0472ca871b7ceccafa921cfc5e6aabcfaec | PR #69 same filename, blob SHA d14a39b2bd6968a3500dfee8169c597f8dc2168a | Same SQL behavior in the inspected bodies, but a comment differs and therefore the file checksum differs. Keep the main/integration file unchanged; the PR #69 copy is not checksum-identical. |
| 055 | 055_community_agent_control_plane.sql | PR #69 inventory identity immutability; PR #73 Containment catalog and hero picks | Three different purposes claim 055. PR #73 is closed Draft and not merged. Its trigger still allows mutation-wars as well as containment, which conflicts with the current Containment-only direction and needs correction before reuse. |
| 056 | 056_community_agent_fencing_and_rate_limits.sql | PR #69 disable-unverified-purchase inventory grants | Version collision across unrelated subsystems. |
| 057 | Integration: 057_community_agent_pairing_retention.sql | PR #69 Steam inventory unlink guard; PR #145 Containment playlist migration | Three different purposes claim 057. The playlist rename is already present in the integration line as migration 061, so PR #145's migration is an alternative proposal, not an additional step to apply. |
| 058 | Integration: account identity link challenge retention | PR #69 inventory event versioning | Version collision. |
| 059 | Integration: mobile and unlink challenge retention | PR #69 restrict inventory worker insert authority | Version collision. |
| 060 | Integration: server instance maintenance indexes | PR #69 lock active cosmetic category | Version collision. |
| 061 | Integration: rename matchmaking playlist to Containment | PR #69 restrict Steam inventory lifecycle mutation | Version collision. Keep the existing integration migration's purpose and number intact. |
| 062 | Integration: provider resource may-exist capacity marker | PR #69 guard Steam identity deletion with inventory | Version collision. |
| 063 | Integration: provider termination confirmation | PR #69 require Steam identity for provider inventory | Version collision. |
| 064 | Integration: provider provisioning operator audit | PR #69 secure inventory integrity trigger functions | Version collision. |
| 065 | Integration/PR #147/PR #154: Community Server owner listing; blob SHA 6e2807ad08164bf599017ee3294d6fc5b9bfa1af | PR #69 validate existing Steam inventory identity | PR #147 and PR #154 carry the same owner-listing migration blob; they are not competing versions with each other. PR #69's 065 is a different migration and conflicts. |
| 066 | No migration 066 in current main or PR #154 integration tree | PR #69 server-registration admission credential hash; PR #111 expired-match recovery expiry indexes; PR #112 expired-match inspection indexes | Three competing 066 candidates. PR #111 and #112 are alternative index designs, not additive migrations. Neither has been validated with representative PostgreSQL 19 EXPLAIN (ANALYZE, BUFFERS) measurements. |
| 067–069 | Not present in current main or PR #154 integration tree | Community Agent branches fix/community-agent-owner-api, fix/community-agent-runtime-column-privileges, and fix/community-agent-auth-rate-limit-order | All three branches contain identical blobs for 067, 068, and 069. This removes file-content disagreement among those three branches, but does not prove their broader code, grants, and tests are interchangeable or compatible with current main. |
| 073 | PR #154: Steam OpenID login challenges | No competing migration identified in the inspected candidate set | Present on the PR #154 integration line; exact PR #154 HEAD CI succeeded. |

### Additional branch-level findings

- PR #69's branch contains the complete proposed cosmetic/inventory chain 046–065 plus migration 066. Current integration has only migration 054 from that chain, and its blob differs from the PR #69 version. Do not cherry-pick the chain or migration 054 in isolation.
- The PR #69 migration 066 is a server-registration credential-hash change, not a cosmetic/inventory migration. Review it independently from the inventory feature.
- PR #111 and PR #112 both replace the active lease index with two expiry indexes. PR #111 uses recovery_scan_id as the second key; PR #112 uses match_id. They target different observed query orderings. No performance winner is established without representative data and measured plans.
- PR #126's migration 033 adds fixed recovery-shard ownership and cursor tables. It conflicts numerically with other 033 candidates and needs its complete worker/runtime design reviewed as a unit.
- PR #145's playlist migration uses version 057, but the integration line already implements the same playlist rename in version 061. Do not apply both.
- The three Community Agent branches containing 067–069 are heavily divergent from current main (the inspected comparisons showed 75–120 commits ahead and 6 behind). Their migration files have identical blob SHAs across the three branches, but this is not a safe basis for merging the branches wholesale.
- The audit branch itself is divergent from current main (9 commits ahead and 4 behind at the time of comparison). Its filename collision script is not present in current main's package.json; the audit branch should be rebased and reviewed separately before that guard is adopted.

### Safe next steps

1. Keep the current main/integration migration files immutable.
2. Treat the integration line's existing 057–065 sequence as the current candidate sequence for that integration branch, not as proof of production application.
3. Resolve the 033 and 066 competing designs by reviewing complete dependent code and tests; do not pick by migration number.
4. Keep PR #69 isolated until its CI failure is diagnosable, its complete chain is reviewed, and the inventory/cosmetic product scope is explicitly accepted.
5. Inspect each target database's migration ledger and checksums before deciding whether any candidate can be renumbered or adopted.
6. Do not run migrations against production or operator databases as part of this repository audit.


## PR #126 follow-up — production recovery shard lease primitives (2026-12-26)

### PR state and exact CI evidence

- PR: https://github.com/kira2000a00-art/Plague-Strike-Server/pull/126
- State observed: open, Draft, mergeable; base branch is test/recovery-shard-fencing-during-reconcile, not main.
- PR HEAD observed: bdbaef644b8ea4daa97eb344291af9810f42991b.
- Exact HEAD commit: https://github.com/kira2000a00-art/Plague-Strike-Server/commit/bdbaef644b8ea4daa97eb344291af9810f42991b
- Push run 51482797779 and pull-request run 51482803624 both completed successfully for the exact HEAD SHA. The PR run's verify and linux-community-agent jobs both succeeded.
- The PR description is stale: it says commit 83c8bb1303eff1bd4263dc5239ed458ff1eae42e is queued, but the current PR HEAD is later commit bdbaef644b8ea4daa97eb344291af9810f42991b and both exact-HEAD runs are successful. Do not repeat the stale queued-CI statement.

### What the PR actually implements

The PR changes five files: CI workflow, migration 033, one PostgreSQL lease manager, and two lease integration/rollback tests.

Migration 033:
- Adds a stored generated SMALLINT shard key derived from match_id using hashtextextended and a fixed modulus of 16.
- Adds a partial index on (recovery_shard_id, recovery_scan_id) for allocated/in_progress matches.
- Creates 16 ownership rows with owner UUID, monotonically incremented BIGINT ownership_epoch, lease expiry and update time.
- Creates 16 independent cursor rows.

Lease manager:
- Claims one free/expired shard with FOR UPDATE SKIP LOCKED.
- Increments ownership_epoch on every claim.
- Uses PostgreSQL clock_timestamp() for claim/renew/release expiry checks.
- Checks owner UUID and epoch on renew/release.
- withOwnedShard starts a transaction, validates the owner/epoch/unexpired lease, and holds FOR SHARE on the ownership row until the protected callback commits or rolls back. This serializes ownership takeover against a callback already holding the share lock.
- The follow-up SQL alias for ownership_epoch is present in the current PR source; the current exact HEAD CI is green.

### Critical integration gap — not active recovery fencing

The PR's own description accurately states that it does not:
- route PostgresExpiredMatchLeaseRecoveryStore.recoverOne through withOwnedShard;
- replace the existing global candidate cursor with per-shard candidate selection; or
- add a recovery worker runtime.

The changed-file list confirms that the existing recovery store, maintenance entry point, and worker runtime are not changed by this PR. The current main recovery store still serializes candidate cursor advancement with one global transaction advisory lock and uses the single expired_match_recovery_cursor from migration 032. Therefore the new shard ownership and cursor tables are currently a schema/lease primitive, not an operationally active production recovery architecture.

The PR's benchmark additions are explicitly prototypes. The cursor benchmark assigns disjoint shards to workers; the real-recovery benchmark adds a test-only benchmark_recovery_shard_id and benchmark cursor table, then calls the existing private recoverOne method. Its own output note says this does not prove production ownership, dynamic worker rebalancing, shard-count migration, or production throughput. Do not present benchmark prototype output as proof that production sharding is faster or safe under live worker churn.

### Stack and migration conflicts

- PR #126 is based on test/recovery-shard-fencing-during-reconcile, not main or PR #154's integration base. Its compare-to-main includes a large stacked history; do not merge the branch wholesale into main.
- The PR adds migration 033_expired_match_recovery_shards.sql, competing with the existing 033 candidates listed above.
- Its test migration chain includes 065_server_process_credential_rotations.sql (blob SHA 6fd83e4a47bdc144722e091254636a41de48c06c). PR #154 integration uses 065_community_server_owner_listing.sql instead. These are incompatible uses of version 065.
- Its test migration chain includes 066_expired_match_inspection_indexes.sql (blob SHA 754b7c5b39a6eff254fc894604c358896a2ffa01). This is another candidate for version 066, competing with PR #69 server-registration credential hash and PR #111's alternative expiry indexes. PR #112 proposes the same inspection-index filename/design family; compare exact blobs before treating as duplicate.
- PR #126's test chain also uses 061_rename_matchmaking_playlist_to_containment.sql. PR #154 integration has a same-purpose migration at 061, but all dependencies in the PR #126 base must be reviewed before transplanting files.

### Operational review findings and unresolved questions

1. Adding a STORED generated column to a populated matchmaking_matches table computes values for existing rows. The migration also creates a normal index in the same transaction. The PR has not supplied a production-sized lock-duration/table-rewrite rehearsal. Before any deployment, measure the operation on a disposable PostgreSQL 19 database with representative table size and write traffic, and define lock timeout/maintenance window or an online backfill alternative.
2. The fixed shard count of 16 is a schema contract. Changing it later requires data/index/cursor/ownership migration and coordinated worker rollout. The PR itself documents that constraint; no adaptive shard-count mechanism exists.
3. The hash-based mapping is stable for a given match_id and fixed hash expression/modulus, but distribution and query plans should be measured on representative match identifiers and data volumes.
4. The global recovery path remains the actual runtime path. Until cursor claims, recovery work, and worker lifecycle are integrated with durable shard ownership, this PR does not reduce global cursor contention in production.
5. No production database was inspected or migrated. No production deployment occurred.

### Decision

PR #126 is a useful, tested lease/schema prototype with green CI at its current HEAD, but it is not ready to merge into main or PR #154. Keep it Draft and isolated. The next engineering step is not to merge migration 033: first design and test the complete integration of shard-local candidate selection plus recoverOne fencing and worker lease lifecycle on top of the chosen canonical integration base. Then resolve the 033/065/066 migration conflicts and rehearse the migration against representative PostgreSQL 19 data.


## PR #111 / #112 / #113 / #118 recovery-index review (2026-12-26)

### Current PR states and exact CI

- PR #111 https://github.com/kira2000a00-art/Plague-Strike-Server/pull/111 — open Draft, HEAD 1de78defcaad7e7af99eabe89413484d1f226098. Exact push run 50843638762 succeeded; verify and linux-community-agent succeeded.
- PR #112 https://github.com/kira2000a00-art/Plague-Strike-Server/pull/112 — open Draft, HEAD a5f0f6ccb6e1ed8a3670c1ebde2f932b912b3442. Exact push run 50844220498 succeeded; verify and linux-community-agent succeeded.
- PR #113 https://github.com/kira2000a00-art/Plague-Strike-Server/pull/113 — open Draft, HEAD 4d78d58c6c00e7b31481673cab3ec6ea5e347dc9. Exact push run 50844791999 and pull_request run 50844834400 succeeded; verify and linux-community-agent succeeded.
- PR #118 https://github.com/kira2000a00-art/Plague-Strike-Server/pull/118 — open Draft, HEAD d03760170acf29f2f3783bbec371947bb45a8150. Exact push run 51696848514 and pull_request run 51696853432 succeeded; verify and linux-community-agent succeeded.
- These are CI results for the stated branch heads, not production deployment or live-database validation.

### These PRs address two distinct query paths

1. PR #112 changes only PostgresExpiredMatchLeaseRecoveryStore.inspectExpired(), the bounded maintenance preview used by src/maintenance.ts before the maintenance run. It does not change claimExpiredCandidates(), selectExpiredCandidates(), recoverOne(), or the actual recovery worker scan.
2. PR #111 / PR #118 concern selectExpiredCandidates(), the actual recovery candidate query:
   recovery_scan_id > cursor AND recovery_scan_id <= ceiling AND expired status/lease predicate ORDER BY recovery_scan_id LIMIT n.

Do not treat #111 and #112 as competing implementations of one query. They are separate read paths and can be evaluated independently.

### PR #112 / #113 — bounded inspection preview has positive synthetic evidence

- PR #112 replaces the inspection query's OR + COALESCE top-N scan with two bounded branches: in-progress by (lease_expires_at, match_id), allocated by (allocation_expires_at, match_id), UNION ALL, then a global bounded ordering.
- Migration candidate 066_expired_match_inspection_indexes.sql adds the matching partial indexes.
- PR #113 benchmarked 500,000 synthetic rows in disposable PostgreSQL 19. Exact verify CI log shows:
  - Legacy query/index shape: Seq Scan, 498,000 rows filtered, 3,229 local buffers read, 20.261 ms.
  - Bounded two-branch query: Merge Append over both partial indexes, 1,000 rows returned to outer limit, 512 local buffer reads + 497 local buffer hits, 1.280 ms.
  - Arithmetic: 20.261 / 1.280 = 15.8289, approximately 15.8x in this single synthetic CI run.
- This is evidence for the inspectExpired preview query shape on that synthetic distribution, not a production latency guarantee. It does not show that recovery processing itself became 15.8x faster.
- The inspection function is invoked by the maintenance CLI as a preview before the maintenance work; it is not the candidate-selection query used by recoverExpired().
- PR #112's source query is scoped and its test adds a query-shape regression test. The new SQL uses an inner LIMIT on each branch and a final outer LIMIT, preserving the global result cap.

### PR #111 / PR #118 — expiry-leading cursor indexes not adopted

- PR #111 proposes (lease_expires_at, recovery_scan_id) WHERE status='in_progress' and (allocation_expires_at, recovery_scan_id) WHERE status='allocated'.
- PR #118 compares the exact selectExpiredCandidates query with the migration-032 scan indexes retained on both sides, and tests first-page, middle-of-sweep, empty-queue, and a split-branch rewrite.
- Exact PR #118 verify CI log (run 51696848514) shows PostgreSQL chose the recovery_scan_id partial candidate index for baseline and alternative exact cursor query. The additional expiry-leading indexes were not selected for the cursor-ordered query.
- First-page: baseline 6.055 ms; expiry-index alternative 5.778 ms; split-branch rewrite 6.491 ms.
- Middle sweep: baseline 5.749 ms; expiry-index alternative 5.463 ms; split-branch rewrite 6.099 ms.
- Empty queue: baseline 15.794 ms; expiry-index alternative 15.098 ms; split-branch rewrite 29.353 ms. The split-branch plan reads 72,009 local hits + 8,213 local reads, versus 36,004 hits + 4,107 reads for baseline.
- The small first/middle differences are not a demonstrated material gain; empty-queue split rewrite is materially worse in this run. The planner continues to use the scan-id candidate index.
- Decision: do not adopt PR #111 expiry-leading cursor indexes or the split-branch cursor rewrite based on these results. Keep PR #111 Draft/unmerged.

### Important correction to PR #118's baseline wording

PR #118 describes its baseline as the complete production index set from migrations 032 and 066. The benchmark SQL's baseline indeed creates the two (expiry_timestamp, match_id) indexes from PR #112 migration 066, while its alternative replaces their suffix with recovery_scan_id. However, at this audit point neither main nor PR #154's integration base contains migration 066_expired_match_inspection_indexes.sql. Therefore that baseline is the PR #112 proposed inspection-index set in the stacked benchmark branch, not evidence that those migration-066 indexes are already deployed in the current main/integration line. The negative finding remains valid for the tested exact query plans: the cursor query used the scan-id candidate index and did not use the additional expiry-leading candidate indexes.

### Migration and integration decision

- Both PR #111 and PR #112 use migration version 066 with different filenames and different SQL. They cannot both be applied as written under the migration runner's unique version/checksum contract.
- PR #112 migration blob SHA: 754b7c5b39a6eff254fc894604c358896a2ffa01.
- PR #111 migration blob SHA: ab58187cf78ff92717fd815c5d797766580d1a70.
- PR #154 integration base currently has migration 032 but no migration 066. It can consider the PR #112 inspection optimization as a separate candidate, but only after rebasing/reviewing the actual source changes onto the canonical integration line and resolving the 066 number with the wider registry.
- Do not transplant PR #111's migration 066. PR #118 is benchmark-only and does not authorize production adoption of its candidate indexes.
- No production migration, production database query, or deployment was performed.

### Decision summary

- PR #111: reject the expiry-leading cursor-index proposal for now; exact-query benchmark did not demonstrate benefit.
- PR #112: retain as a potentially useful bounded maintenance-preview optimization; synthetic PostgreSQL 19 evidence is positive, but migration 066 must be renumbered/resolved and the code rebased onto the canonical integration base before adoption.
- PR #113: keep as benchmark evidence only; do not infer production throughput from its single synthetic run.
- PR #118: retain as negative benchmark evidence; do not add its candidate cursor indexes or split-branch rewrite.


## PR #155 — integration-safe expired-match inspection optimization (2026-12-26)

- PR: https://github.com/kira2000a00-art/Plague-Strike-Server/pull/155
- Stacked base: PR #154 branch `integration/backend-full-with-steam-openid`, base SHA `5e755babdf9d2e81a929f55716534a72a0987fcc`.
- Head branch: `fix/expired-match-inspection-074`.
- Exact HEAD SHA: `8f5d041f80fe8f801bee457051237d9f7ff72942`.
- PR state at audit: open, Draft, mergeable true, 3 changed files.
- Exact push CI run `51879111408` completed successfully at HEAD `8f5d041f80fe8f801bee457051237d9f7ff72942`: both `verify` and `linux-community-agent` jobs succeeded. The verify job completed TypeScript type-check, production build, test suite, PostgreSQL 19 validation, and disposable database backup/restore. This is branch CI, not production validation.

### Scope
- `src/postgres-expired-match-lease-recovery-store.ts`: changes only `inspectExpired()` to use two bounded top-N expiry branches with a final global limit.
- `migrations/074_expired_match_inspection_indexes.sql`: replaces the old in-progress lease index with the matching (lease_expires_at, match_id) partial index and adds the allocated expiry partial index.
- `src/postgres-expired-match-lease-recovery-store.test.ts`: adds a SQL-shape regression test and loads migration 074 in the current integration fixture.

### Compatibility checks
- PR #154 integration directory contains migrations 001-032, 054-065 and 073; it has no 066 or 074 at its current HEAD.
- PR #154's existing recovery test fixture ends at migration 032. PR #112's separate fixture also loads `065_server_process_credential_rotations.sql`, which conflicts by version with PR #154's `065_community_server_owner_listing.sql`. PR #155 deliberately does not copy that unrelated fixture dependency.
- PR #155 uses 074 after the current integration head's 073. Changed-file review of PRs #119-154 found no migration numbered above 073 (PR #145 proposes 057; PR #146/151 propose 073; PR #147/152/153/154 propose 065). Older gaps 067-072 remain unexplained in the migration registry; no target database has been inspected.
- PR #155 changes no recovery-cursor query, claim algorithm, recoverOne transaction, worker lifecycle, or PR #111 cursor indexes.
- PR #155 is a stacked PR. It is not intended to merge before its base PR #154 is integrated.

### Benchmark interpretation
PR #113's synthetic PostgreSQL 19 benchmark is evidence for the inspection query plus its matching indexes as a combined change on 500,000 synthetic rows. It does not isolate index-only contribution, prove production latency, or measure recovery worker throughput. The observed single-run timings are 20.261 ms legacy vs 1.280 ms bounded query; keep the result explicitly labeled synthetic.

### Safety
No production database access, migration execution, deployment, paid infrastructure, or merge occurred.

### Post-CI source review
- Re-fetched all three PR #155 files after CI; their blob SHAs are:
  - store: `72c76c1f68fa589bf79db557cc679d582c643925`
  - test: `0e3a449dbeb9858dca079f0b3c4ee8b8e7b079a9`
  - migration: `ea2eb13a82f5311525c9665881d3c3e3882852ce`
- Confirmed migration 030 originally created `matchmaking_matches_active_lease_idx` only on `lease_expires_at` for `status='in_progress'`; migration 074 replaces it with the same predicate plus `match_id`, and adds the matching allocated-expiry index.
- Confirmed the recovery worker's actual `selectExpiredCandidates()` remains unchanged: it filters/orders by `recovery_scan_id` and is supported by migration 032's recovery scan candidate index. The old lease index is not the cursor index.
- The changed `inspectExpired()` still applies a global final `LIMIT $1`; each branch is independently limited to $1, so the candidate union is bounded by at most 2×limit before the final top-N. Its returned count remains capped at limit.
- PR #155 compare against PR #154 base remains exactly 7 commits ahead, 0 behind, and exactly 3 changed files. PR #154 base HEAD is still `5e755babdf9d2e81a929f55716534a72a0987fcc`.
- CI passed, but no live PostgreSQL plan/latency benchmark was run on this branch. PR #113's benchmark remains the only performance evidence and is synthetic.
- Decision remains: retain PR #155 as a tested Draft stacked on PR #154; do not merge until base integration is deliberately handled. No production migration/deployment.


## Integration branch ancestry and AGENTS guidance PR #156 (2026-12-26)

### PR #147 / #148 / #152 relationship to PR #154
- PR #154 HEAD: `5e755babdf9d2e81a929f55716534a72a0987fcc`.
- PR #147 HEAD: `e0f9d6e35dae8027505fba82c12c8330e5d00566`; compare PR #147 head -> PR #154 head reports `ahead`, 81 commits ahead, 0 behind.
- PR #148 HEAD: `11e92429e7df9dd1efdcb547061cb3e9cb6c62bb`; compare PR #148 head -> PR #154 head reports `ahead`, 92 commits ahead, 0 behind.
- PR #152 HEAD: `10684787685f2a73cb9c177884be60b3e3ec2d68`; compare PR #152 head -> PR #154 head reports `ahead`, 59 commits ahead, 0 behind.
- These comparisons establish that PR #154 descends from those three heads. Their owner-listing and Agent enrollment code is already in the #154 integration line; they are not separate additions to transplant again. Do not close the older PRs automatically; they remain open Drafts pending deliberate cleanup.

### PR #149 / #150 AGENTS documents
- PR #149 adds only root `AGENTS.md` on top of PR #148.
- PR #150 adds only `agent/linux/AGENTS.md` on top of PR #149.
- Neither docs commit is in PR #154. Compare PR #150 head `2e8f38996317f3429d12d3c5d666d57f70508d31` -> PR #154 head reports diverged (PR #154 is 92 commits ahead and lacks the two docs commits). No push CI runs were returned for exact PR #149/#150 heads.
- Reviewed key claims against PR #154 source: root package dependencies and workflow; Linux `bootstrap.go`, terminal input, systemd unit and sudoers. Enrollment preflights output directory/destination before the HTTP request, uses TLS 1.2 minimum, disables redirects, bounds response bytes, and writes a new mode-0600 config. The fixed unit and sudoers allowlist agree.
- PR #149/#150 are not safe to merge wholesale into the PR #154 line because their branch history is stacked on #148; carry only the two documentation files onto the canonical integration head.

### PR #156 — clean AGENTS documentation integration
- PR: https://github.com/kira2000a00-art/Plague-Strike-Server/pull/156
- Base: `integration/backend-full-with-steam-openid`, base SHA `5e755babdf9d2e81a929f55716534a72a0987fcc`.
- Head branch: `fix/backend-agents-guidance`; exact HEAD `93925b1facb5d87411b9c54c5ced121af48e9be5`.
- State: open Draft; mergeable true at last check; exactly 2 changed files; compare reports 2 commits ahead, 0 behind.
- Files: root `AGENTS.md` and `agent/linux/AGENTS.md`. No runtime code or migration changes.
- Exact push CI run `51879498876` was in progress at the time of this registry update. Do not call it passed until completed successfully at the exact HEAD.
- PR #156 carries only the two reviewed documents onto the PR #154 integration head, avoiding unrelated branch history from #149/#150.
- No production deployment, migration, or database action occurred.


## Follow-up — Containment PR #145 and Steam OpenID ancestry (2026-12-26)

### PR #145 playlist rename is superseded on the canonical integration line
- PR #145: https://github.com/kira2000a00-art/Plague-Strike-Server/pull/145
- PR #145 head: `831a8e38ef6f97fd589a8e61e2fd6b3a2945ed12`; base ref was `fix/reject-late-matchmaking-allocation-completion`.
- PR #145 proposes migration `057_containment_matchmaking_playlist.sql`, which conflicts numerically with the canonical integration line's `057_community_agent_pairing_retention.sql` (blob SHA `8af550a6be79d52583ff0fd9aa2654386b2718b0`).
- Canonical integration already has `061_rename_matchmaking_playlist_to_containment.sql` (blob SHA `f25b96b74eb95ee1bf2032f9b7c96431d1f73dcf`). It migrates both matchmaking ticket and match rows from `mutation-wars` to `containment`, and reinstates the Containment-only match constraint.
- Canonical integration source `src/matchmaking-ticket-http-handler.ts` has the exact same blob SHA as PR #145 (`2ede330303918b27211ccdd6630023d85e19fc91`), and current matcher documentation identifies `containment` as the only enabled playlist. Thus the public queue identifier change is already present.
- Do not transplant PR #145 migration 057; it would collide with Agent pairing retention. The playlist migration has already been represented as canonical migration 061 on this integration line.
- PR #145 also includes allocator/match-store hardening. Compared relevant source against canonical integration:
  - PR #145 allocator locks and validates a worker lease token before allocation writes. Canonical integration instead locks and validates the persisted canonical match/roster, checks the fixed allocation window and server state/heartbeat, and uses a per-match advisory lock.
  - PR #145 completion is a direct match-row update. Canonical integration completion additionally serializes on the match advisory lock, locks/checks the server row and heartbeat, and verifies the ten-player roster before completion.
  - PR #145 failure handling checks for committed allocations after locking the match row. Canonical integration serializes allocation/failure on the same per-match advisory lock and checks for committed reservations before failing the match.
- The canonical integration implementations are not byte-identical; they enforce stronger/different canonical match and server invariants. Do not cherry-pick PR #145 source files over them. If later tests reveal a missing case, port only that test/behavior after reviewing the current canonical implementation.
- PR #145 remains open Draft. No merge/close action taken.

### PR #146 Steam OpenID ancestry
- PR #146 head: `0c1783791a585e03c84b99aa65d28120c0fd23b8`.
- Compare PR #146 head -> PR #154 head `5e755babdf9d2e81a929f55716534a72a0987fcc` reports `ahead`, 502 commits ahead, 0 behind.
- PR #154's changed-file list includes the Steam OpenID handler, verifier, challenge store, tests, migration 073 and runtime integration. The Steam OpenID implementation is already present on the canonical integration line; do not transplant PR #146 again.
- PR #154 exact push run `51877146898` and pull_request run `51877146898` both report success at its stated HEAD in the audit record; this confirms branch CI only, not deployment or live database migration.

### PR #156 CI completion
- Exact PR #156 HEAD: `93925b1facb5d87411b9c54c5ced121af48e9be5`.
- Push run `51879498876` completed successfully. Both `verify` and `linux-community-agent` jobs completed with conclusion `success`.
- PR #156 remains open Draft, based on PR #154 HEAD `5e755babdf9d2e81a929f55716534a72a0987fcc`; exactly two files added: root `AGENTS.md` and `agent/linux/AGENTS.md`.
- No merge, production deployment, or migration was performed.


### PR #144 allocation-deadline guard is already represented in canonical integration
- PR #144: https://github.com/kira2000a00-art/Plague-Strike-Server/pull/144
- PR #144 head: `acfdb14a8e557772ecd6230ae4a803fab73bbafc`; it adds a deadline check to `completeAllocation()` and PostgreSQL tests for expired deadlines and expired worker-lease takeover.
- Canonical integration's `src/postgres-matchmaking-match-store.ts` already checks `allocation_expires_at > clock_timestamp()` during completion. It additionally takes the per-match advisory lock, locks/checks the server row and heartbeat, and verifies the persisted ten-player roster before marking a match allocated.
- Canonical integration's `src/postgres-matchmaking-match-store.test.ts` contains deadline-expiry assertions and a separate gated race test for allocator/failure serialization. This is not a direct byte-identical transplant of PR #144; the canonical implementation has additional lock-order and server-state invariants.
- Do not cherry-pick PR #144's direct update over the canonical completion flow. Keep PR #144 open Draft pending broader cleanup; no merge/close action taken.
- PR #145 builds on an older matchmaking branch and proposes a conflicting migration 057; its playlist migration is superseded by canonical migration 061. See the preceding PR #145 section.



## Follow-up — matchmaking lease-expiry test coverage PR #157 (2026-12-26)

- PR: https://github.com/kira2000a00-art/Plague-Strike-Server/pull/157
- Base: `integration/backend-full-with-steam-openid`, exact base SHA `5e755babdf9d2e81a929f55716534a72a0987fcc`.
- Head branch: `test/matchmaking-expired-lease-takeover`; exact HEAD `aad129e7036ccd865d4ae716d93dc03d94d19257`.
- State at this audit: open Draft, mergeable true, 3 commits ahead, 0 behind; 2 changed files.
- Adds 46 lines to `src/postgres-matchmaking-match-store.test.ts`: after worker A's `locked_until` expires while `allocation_expires_at` remains in the future, worker B reclaims the same match with attempt incremented and a different lease token. A stale failure callback from worker A must return `lease_lost`; worker B explicitly fails the match for test cleanup.
- The test queries both expiry predicates before takeover, distinguishing worker-lease expiry from match allocation-window expiry.
- Adds `integration/backend-full-with-steam-openid` to the CI workflow's pull-request base-branch filter. Previously the workflow omitted this canonical integration base; push runs were only selected by configured branch-name filters. This makes PR validation target the integration line explicitly.
- No runtime source or migration changed.
- Exact PR workflow run `51921881100` was queued at the time of this registry update. Do not mark PR #157 verified until both required jobs pass at exact HEAD.
- PR #143's original test-only branch run `50929752264` succeeded, but that run is not a substitute for testing the ported change on the canonical integration base.
- No merge, production migration, or deployment.


## Follow-up — Community Agent 057–072 and PR #157 CI (2026-12-26)

### PR #157 exact CI and fixture correction
- PR: https://github.com/kira2000a00-art/Plague-Strike-Server/pull/157
- Initial HEAD `aad129e7036ccd865d4ae716d93dc03d94d19257`, run `51921881100`, failed only `verify` test suite; `linux-community-agent` succeeded.
- Exact failure: `src/postgres-matchmaking-match-store.test.ts:310`, expected 10 expired fixture tickets but observed 20. The added lease-takeover scenario reused the shared `match-account-*` prefix, so its cleanup rows were counted by an existing assertion.
- Corrected the test helper with an optional account prefix and assigned the new scenario `lease-expiry-match-account-*`; existing assertions remain scoped to their original `match-account-*` fixtures.
- Final PR HEAD: `13be69ce35796321671404931abc64fdb86b5c97`.
- Exact run `51922107278` completed successfully: `verify` and `linux-community-agent` both success. The verify job includes type-check, production build, full test suite, PostgreSQL 19 validation and disposable database backup/restore.
- PR #157 remains open Draft, mergeable, based on PR #154 base SHA `5e755babdf9d2e81a929f55716534a72a0987fcc`. Exactly two files changed: the matchmaking PostgreSQL test and CI workflow branch filter. No runtime code or migrations changed.

### Clarification: SQL migration versions 067–072
- The canonical PR #154 integration line contains 45 SQL migration files and no files numbered 067–072.
- SQL migrations 067, 068 and 069 exist on `fix/community-agent-owner-api`, `fix/community-agent-runtime-column-privileges` and `fix/community-agent-auth-rate-limit-order`; all three refs have identical migration blobs:
  - 067 `b2e7b5b8ba2a46a2bc8b18fe540832e600fa5c7c`
  - 068 `dd8ee4d137121773c0d068b90e777e92dbad3f14`
  - 069 `4e806c16e90d2338baa59b257d4ba7a79f158a59`
- No SQL files numbered 070, 071 or 072 were found in those refs or in canonical integration/main. The similarly numbered `docs/architecture/070-072-*.md` are architecture/audit documents, not SQL migrations. Do not fill those version numbers based on document names.
- The owner-API branch is heavily divergent from canonical integration (compare reports 120 commits ahead / 537 behind); runtime and docs must be ported selectively, never merged wholesale.

### Migration 057 / 067 — same logical owner-command rate-limit change
- Old Community Agent feature branch has `057_community_agent_owner_command_rate_limit.sql` blob `2decb9082a5dc6168563f393dca1a00661e7b0ee`.
- Owner-API branches have the same logical change as provisional migration 067, blob `b2e7b5b8ba2a46a2bc8b18fe540832e600fa5c7c`. Both extend `community_agent_rate_limit_buckets.action` with `owner_command`; they are semantic duplicates under different version numbers, not two independent features.
- Canonical integration migration 065 already extends the action constraint for `owner_list` and `owner_update`, matching the owner listing routes present in PR #154. Canonical integration does not yet have the separate owner command/revoke/rotate handler that consumes `owner_command`.
- Decision: do not add either 057 or 067 now. If owner-command endpoints are approved and ported, reconcile the historical ledger first and add the required action value in one correctly numbered migration.

### Migration 058 — command delivery lease is already represented in canonical integration
- Old feature branch migration 058 blob `d596531129eff321d872b0179b858a562ad16092` adds explicit `delivery_lease_expires_at` and `delivery_attempts` columns and supports redelivery after the lease expires.
- Canonical integration implements the same core delivery-recovery behavior without those columns: `pollCommand()` reclaims a delivered command when its `last_transition_at` is older than configured `deliveryLeaseSeconds`, or when the delivered process generation differs. It serializes the operation under a transaction locking the server and credential rows.
- Canonical integration tests assert the reclaim predicate and configured 30-second lease, and validate unsafe lease configuration. The SQL schema already has `last_transition_at` from migration 056.
- Decision: do not port migration 058 or its older Store implementation. It would duplicate an existing canonical behavior and add a second representation of lease expiry. Preserve the current `last_transition_at` contract unless a future measured requirement justifies explicit lease columns.

### Migrations 068 / 069 — not compatible with approved installation topology
- Migration 068 creates `community_agent_credential_rotation_requests` keyed by `community_server_id`; credential rotation is therefore server-instance scoped.
- Migration 069 creates `community_agent_enrollment_requests` binding a pairing challenge, credential and `community_server_id`; enrollment remains one Agent credential per server record.
- The approved target architecture is one VPS/host = one Agent installation, with one installation managing 0..N child game-server instances. Credential and enrollment identity must therefore be installation-scoped, while commands/heartbeat/process generations remain child-instance scoped.
- Decision: do not port 068/069 as written. Redesign their keys, foreign keys, ownership invariants, enrollment recovery and credential lifecycle together with the installation-parent schema and Agent protocol. No migration number is assigned until the complete schema chain is reconciled.

### Current integration enrollment contract — verified but not crash-recoverable
- Canonical integration `agent/linux/internal/agent/bootstrap.go` sends only `protocolVersion: "1"` and `pairingCode` to `POST /v1/community-agent/enroll`; it expects Backend to return `communityServerId`, `credentialId` and plaintext `agentCredential`.
- Canonical integration `src/community-agent-http-handler.ts` accepts exactly that two-field request, creates the Agent token server-side, and returns the secret once. Thus current Go bootstrap and current Backend handler are structurally aligned.
- This flow is not idempotent after a lost HTTP response: the pairing challenge may be consumed and the newly generated credential may be lost before the Agent writes its mode-0600 config. Current code preflights the destination and protects file permissions, but it does not persist a client-generated credential/idempotency tuple before the network request.
- The owner-API branch changes Backend enrollment to require a client-generated credential and idempotency key, stores only the digest and returns identifiers; its own architecture audit documents that the older Go transport is incompatible with that contract.
- Decision: do not transplant the owner-API enrollment handler/migrations in isolation. The approved installation identity, durable local retry state, proof-of-possession, enrollment idempotency, and 1:N child-server authorization must be designed and implemented as one cross-layer contract across PostgreSQL, Backend, Linux Agent and Manager.

### Architecture documents 069–072 (not migrations)
- `docs/architecture/069-community-agent-installation-identity.md` records the approved 1:1 VPS-to-Agent-installation and 1:N installation-to-managed-server topology, explicitly distinguishing approved architecture from implementation.
- `070-community-agent-v1-transport-compatibility-audit.md` documents the incompatible owner-API enrollment contract vs the older Go transport on the reviewed refs.
- `071-community-agent-multi-server-schema-impact.md` documents why the current credential-to-server schema cannot represent one installation with multiple child servers.
- `072-community-agent-migration-history-reconciliation.md` records the old 057/058 history and explicitly blocks schema migration until actual target ledgers and branch history are reconciled.
- These documents support the no-transplant decisions above; they do not prove any target database has applied these migrations. No live database was queried.


## Follow-up — architecture documentation PR #158 (2026-12-26)

- PR: https://github.com/kira2000a00-art/Plague-Strike-Server/pull/158
- Base: `integration/backend-full-with-steam-openid`, SHA `5e755babdf9d2e81a929f55716534a72a0987fcc`.
- Head branch: `docs/community-agent-installation-architecture`; exact HEAD `cf2098c03b0c045aab0a05702a4f4c1b66cbcf15`.
- State: open Draft, mergeable true at last check; compare reports 6 commits ahead, 0 behind; exactly four added files.
- Files: architecture documents 069 (approved installation identity), 070 (v1 transport compatibility), 071 (multi-server schema impact), and 072 (migration history reconciliation).
- Added a current PR #154 integration comparison: current Go bootstrap and Backend enrollment agree on the old two-field contract, but enrollment cannot recover the same server-generated credential after a lost response; owner-API branch's client-generated credential/idempotency contract is not compatible with current Agent code.
- Documented that old migration 058's essential delivery-lease recovery behavior is already implemented in canonical integration via `last_transition_at` and configured `deliveryLeaseSeconds`; do not duplicate it.
- Clarified that 057 / 067 owner-command rate-limit change is not consumed by current integration routes, and 068/069 are server-instance scoped rather than installation scoped.
- Corrected the five-ref migration inventory table. No runtime source, SQL migration, workflow or config changes.
- No PR CI run was triggered because the current base-branch workflow filter still omits `integration/backend-full-with-steam-openid`; PR #157 contains a filter correction but remains unmerged. PR #158 is documentation-only and is not CI-verified.
- No database was queried, no migrations applied, no deployment or paid resource used.



## Follow-up — Installation v2 cross-layer contract added to PR #158 (2026-12-26)

- PR: https://github.com/kira2000a00-art/Plague-Strike-Server/pull/158
- Branch: `docs/community-agent-installation-architecture`
- New exact HEAD: `20719637469f7080c46d6477b8f5c4fc6d83d48a`.
- New file: `docs/architecture/community-agent-installation-v2-contract.md`, blob `cf640103614365d849ebf0ba585c78a408e76873`.
- PR now contains five documentation files; compare against PR #154 base reports 7 commits ahead / 0 behind.
- The new contract specifies identity boundaries, target PostgreSQL entities and ownership constraints, enrollment v2 request/response and idempotency semantics, Ed25519 proof-of-possession, separate owner creation of child instances, explicit child-scoped Agent routes, per-child process fencing, Manager lifecycle, installation revocation/rotation, safe backfill and staged rollout, and required test matrix.
- Explicitly states runtime bearer-token proof-of-possession on every request is out of initial scope; no claim that v2 is implemented.
- No SQL, runtime code, workflow or configuration changes. No CI run: base workflow filter still excludes the integration branch and PR #157 filter fix is not merged.
- No database access, migration, deployment or paid resource use. PR remains open Draft.



- Follow-up revision to PR #158: exact HEAD `ecbeb939419e44e30c1076f5979cdf9385c714b0`; five docs, 8 commits ahead / 0 behind PR #154 base; open Draft, mergeable true on re-fetch.
- Tightened `community-agent-installation-v2-contract.md`: local Agent atomically transitions pending enrollment state and removes one-time pairing material after successful enrollment; explicit global DB lock order is installation → credential → child server → command. Latest blob `9697e3b036882f8b0a52b127b6616db27bf5a633`.
- PR body updated to reflect 8 commits ahead and these two details. Still documentation-only and not CI-verified because the integration base is not in the current workflow PR filter. No migrations or deployments.
