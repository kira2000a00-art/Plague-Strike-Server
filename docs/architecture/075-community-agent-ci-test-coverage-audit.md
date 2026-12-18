# Community Agent CI and Test-Coverage Audit

**Status:** Workflow and source-level test inventory reviewed; remediation planning only.  
**Audited ref:** `fix/community-agent-owner-api`.  
**Related audit:** `074-community-agent-command-state-transition-matrix.md`.  
**Runtime/database:** No local test command was executed. The GitHub CI job used its disposable PostgreSQL 19 service; no production or shared database was accessed.

## 1. CI workflow

Inspected `.github/workflows/ci.yml` (workflow name: `Server Directory CI`).

The `verify` job currently:
1. Runs on `ubuntu-latest`.
2. Starts a PostgreSQL 19 service and waits for `pg_isready`.
3. Sets `DATABASE_URL` to the disposable CI database.
4. Checks the API systemd unit and referenced paths.
5. Verifies PostgreSQL major version is exactly 19.
6. Runs provider-worker deployment/release-switch verification.
7. Runs `npm ci`.
8. Runs `npm run typecheck`.
9. Runs `npm run build`.
10. Runs `npm test`.
11. Creates and verifies a PostgreSQL backup, restores it into a separate disposable database, and checks migration count plus a required table.

The workflow therefore has an integration-test-capable PostgreSQL service, not just static TypeScript checks.

## 2. Current test command and gating

`package.json` defines:
- `typecheck`: `tsc --noEmit`
- `build`: `tsc -p tsconfig.build.json`
- `test`: `tsx --test src/*.test.ts`

The inspected `src/postgres-community-agent-owner.test.ts` contains one large PostgreSQL integration test. It is declared with `{ skip: !DATABASE_URL }`; in CI the workflow sets `DATABASE_URL`, so this test is eligible to execute. When run without that environment variable, the entire test is skipped rather than exercising the database behavior.

The integration test creates an isolated schema, applies migrations 055, 056, 067, 068, and 069, and drops the schema in `finally`. It does not apply migration 054 in this test body. No database was queried in this audit to determine the actual deployed migration ledger.

## 3. Existing coverage confirmed by source

The inspected integration test covers:
- enrollment idempotency and recovery, including a simulated lost COMMIT acknowledgement;
- conflicting enrollment retries and one-time pairing redemption under concurrency;
- append-only enrollment/audit protections;
- owner isolation for server listing and command creation;
- owner command creation in the `queued` state;
- credential rotation/revocation and cancellation of active commands;
- old credential rejection after rotation/revoke;
- a poll → ACK path used to set up a revoke race;
- ACK vs revoke concurrency;
- result vs revoke concurrency;
- concurrent credential rotations and single-active-credential invariant;
- audit event counts for credential rotation/revocation and command cancellation.

This is meaningful integration coverage for enrollment and credential lifecycle. It does not establish full command lifecycle correctness.

## 4. Coverage gaps identified

The inspected test does not contain dedicated assertions for:
- poll ordering across multiple queued commands;
- poll behavior for expired queued commands;
- expiry of delivered, accepted, or running commands;
- command expiry audit records (the current implementation does not append a dedicated expiry audit event);
- ACK accepted/rejected idempotency and invalid transition matrix;
- result accepted → running → succeeded/failed transitions as a complete independent lifecycle;
- duplicate result idempotency and conflicting result payloads;
- stale process-generation heartbeat replacement and its effect on accepted/running commands;
- accepted/running recovery after Agent process restart;
- the future lease expiry/redelivery algorithm (not present on the current branch);
- worker/maintenance expiry processing (no such Community Agent worker was found in the inspected maintenance sources);
- poll vs poll contention and duplicate delivery prevention;
- command expiry worker races with poll, ACK/result, revoke, and rotate.

The test file's single broad integration case also makes failures harder to isolate and diagnose. Prefer smaller focused tests grouped by enrollment, command state transitions, expiry/recovery, credential lifecycle, and concurrency.

## 5. CI run evidence

For commit `5d1d24719e42c3f3364dc1d747316038234a0dfa`, GitHub reported:
- workflow: `Server Directory CI`
- run number: `2542`
- run ID: `50397147063`
- job: `verify`
- job ID: `155489969804`
- conclusion: `failure`

The GitHub job-log download endpoint returned `404 BlobNotFound`; the job-steps endpoint returned an empty list. The failing step and root cause therefore remain unknown. Do not attribute this failure to the documentation commit or to a particular workflow command without logs.

## 6. Recommended remediation order

1. Recover actionable CI logs or trigger a controlled rerun when appropriate; record the exact failing step before changing code.
2. Split the existing monolithic PostgreSQL integration test into focused test cases without reducing its current assertions.
3. Add direct poll/ACK/result lifecycle tests, including idempotency, invalid transitions, ordering, and generation fencing.
4. Define expiry semantics and audit schema before writing expiry tests that assume a new contract.
5. Design and implement bounded expiry/reconciliation worker only after lock ordering, retry semantics, and multi-replica behavior are specified.
6. Add lease/redelivery tests only together with the durable Agent command journal and idempotent execution contract.
7. Keep CI's PostgreSQL 19 disposable service and backup/restore verification; do not use production/shared database credentials in tests.

## 7. Evidence boundary

Inspected:
- `.github/workflows/ci.yml`
- `package.json`
- `src/postgres-community-agent-owner.test.ts`
- `src/postgres-community-agent-store.ts`
- `src/community-server-owner-http-handler.ts`
- GitHub Actions run/job metadata for run 2542.

No source implementation was changed, no tests were run locally, no database migration was applied, and no production behavior is claimed.

## 8. Follow-up CI result for this audit commit

The commit adding this document (`886229563d0078ed28175e991e6b6e2707f98d3b`) triggered Server Directory CI run #2544 (run ID `50402494158`). The `verify` job (ID `155508253418`) completed with `failure`. Its job-log download again returned `404 BlobNotFound`, and the jobs response did not include step details. The failing step and root cause remain unknown. This is a recorded CI failure, not evidence that this documentation-only change caused it.
