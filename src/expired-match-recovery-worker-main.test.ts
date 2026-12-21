import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { assertExpiredMatchRecoverySchema } from "./expired-match-recovery-worker-main.js";

function fakePool(ledgerPresent: boolean, schema?: Record<string, unknown>): Pick<Pool, "query"> {
  let calls = 0;
  return {
    query: (async () => {
      calls += 1;
      if (calls === 1) return { rows: [{ present: ledgerPresent }] };
      return { rows: [schema ?? {}] };
    }) as unknown as Pool["query"],
  };
}

const validSchema = {
  migration_032: "032_expired_match_recovery_scan_cursor.sql",
  migration_033: "033_expired_match_recovery_shards.sql",
  ownership_table: true,
  cursor_table: true,
  shard_columns: true,
  ownership_rows: 16,
  cursor_rows: 16,
};

test("recovery worker schema preflight accepts fully applied shard migrations", async () => {
  await assertExpiredMatchRecoverySchema(fakePool(true, validSchema));
});

test("recovery worker schema preflight rejects a missing migration ledger", async () => {
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool(false)),
    /migration ledger is missing/,
  );
});

test("recovery worker schema preflight rejects incomplete shard migration state", async () => {
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool(true, {
      ...validSchema,
      migration_033: null,
    })),
    /migrations 032\/033 are not fully applied/,
  );
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool(true, {
      ...validSchema,
      ownership_rows: 15,
    })),
    /migrations 032\/033 are not fully applied/,
  );
});
