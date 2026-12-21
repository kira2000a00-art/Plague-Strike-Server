import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { assertExpiredMatchRecoverySchema } from "./expired-match-recovery-worker-main.js";

const validMigrations = [
  { version: "032", name: "032_expired_match_recovery_scan_cursor.sql" },
  { version: "033", name: "033_expired_match_recovery_shards.sql" },
];
const validRelations = {
  ownership_table: true,
  cursor_table: true,
  shard_columns: true,
};
const validCounts = { ownership_rows: 16, cursor_rows: 16 };
const validRole = {
  can_login: true,
  is_superuser: false,
  can_create_db: false,
  can_create_role: false,
  can_replicate: false,
  bypasses_rls: false,
  inherits_roles: false,
  has_no_role_memberships: true,
};

function fakePool(options: {
  ledgerPresent?: boolean;
  migrations?: typeof validMigrations;
  relations?: typeof validRelations;
  counts?: typeof validCounts;
  role?: Partial<typeof validRole>;
} = {}): Pick<Pool, "query"> {
  let calls = 0;
  return {
    query: (async () => {
      calls += 1;
      if (calls === 1) return { rows: [{ present: options.ledgerPresent ?? true }] };
      if (calls === 2) return { rows: options.migrations ?? validMigrations };
      if (calls === 3) return { rows: [options.relations ?? validRelations] };
      if (calls === 4) return { rows: [options.counts ?? validCounts] };
      if (calls === 5) return { rows: [{ ...validRole, ...options.role }] };
      throw new Error("Unexpected schema preflight query.");
    }) as unknown as Pool["query"],
  };
}

test("recovery worker schema preflight accepts fully applied shard migrations", async () => {
  await assertExpiredMatchRecoverySchema(fakePool());
});

test("recovery worker schema preflight rejects a missing migration ledger", async () => {
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool({ ledgerPresent: false })),
    /migration ledger is missing/,
  );
});

test("recovery worker schema preflight rejects missing migrations before querying shard tables", async () => {
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool({ migrations: [validMigrations[0]] })),
    /migrations 032\/033 are not fully applied/,
  );
});

test("recovery worker schema preflight rejects missing shard tables or columns", async () => {
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool({
      relations: { ...validRelations, ownership_table: false },
    })),
    /migrations 032\/033 are not fully applied/,
  );
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool({
      relations: { ...validRelations, shard_columns: false },
    })),
    /migrations 032\/033 are not fully applied/,
  );
});

test("recovery worker schema preflight rejects incomplete shard seed rows", async () => {
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool({
      counts: { ownership_rows: 15, cursor_rows: 16 },
    })),
    /migrations 032\/033 are not fully applied/,
  );
});

test("recovery worker preflight rejects privileged PostgreSQL login roles", async () => {
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool({
      role: { is_superuser: true },
    })),
    /dedicated non-privileged LOGIN role/,
  );
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool({
      role: { can_create_db: true },
    })),
    /dedicated non-privileged LOGIN role/,
  );
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool({
      role: { can_create_role: true },
    })),
    /dedicated non-privileged LOGIN role/,
  );
});

test("recovery worker preflight rejects inherited or role-member PostgreSQL identities", async () => {
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool({
      role: { inherits_roles: true },
    })),
    /dedicated non-privileged LOGIN role/,
  );
  await assert.rejects(
    () => assertExpiredMatchRecoverySchema(fakePool({
      role: { has_no_role_memberships: false },
    })),
    /dedicated non-privileged LOGIN role/,
  );
});
