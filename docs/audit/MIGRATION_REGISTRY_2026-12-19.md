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
