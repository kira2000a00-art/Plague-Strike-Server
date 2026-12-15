import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";

const databaseUrl = process.env.DATABASE_URL;

test(
  "PostgreSQL match allocation store only returns active server-side allocations",
  { skip: !databaseUrl },
  async (t) => {
    const schema = "psz_allocation_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 4,
      options: "-c search_path=" + schema,
    });

    try {
      const migration = await readFile(
        new URL("../migrations/004_match_allocations.sql", import.meta.url),
        "utf8",
      );
      await pool.query(migration);
      const store = new PostgresMatchAllocationStore(pool);
      const now = Math.floor(Date.now() / 1000);

      await t.test("creates and resolves a trusted allocation", async () => {
        const command = {
          allocationRequestId: "allocation-request-1",
          accountId: "psz-account-1",
          matchId: "match-1",
          serverInstanceId: "PS-10001",
          expiresAtSeconds: now + 120,
        };
        assert.deepEqual(await store.createAllocation(command), { status: "created" });
        assert.deepEqual(await store.findActiveAllocation(command.accountId), {
          allocationRequestId: command.allocationRequestId,
          matchId: command.matchId,
          serverInstanceId: command.serverInstanceId,
        });
      });

      await t.test("rejects duplicate allocation requests and parallel active allocations", async () => {
        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "allocation-request-1",
          accountId: "psz-account-1",
          matchId: "match-other",
          serverInstanceId: "PS-10002",
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });

        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "allocation-request-2",
          accountId: "psz-account-1",
          matchId: "match-2",
          serverInstanceId: "PS-10002",
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
      });

      await t.test("concurrent allocation attempts for one account serialize safely", async () => {
        const attempts = await Promise.all([
          store.createAllocation({
            allocationRequestId: "allocation-concurrent-a",
            accountId: "psz-account-concurrent",
            matchId: "match-concurrent-a",
            serverInstanceId: "PS-10004",
            expiresAtSeconds: now + 120,
          }),
          store.createAllocation({
            allocationRequestId: "allocation-concurrent-b",
            accountId: "psz-account-concurrent",
            matchId: "match-concurrent-b",
            serverInstanceId: "PS-10005",
            expiresAtSeconds: now + 120,
          }),
        ]);
        assert.equal(attempts.filter(result => result.status === "created").length, 1);
        assert.equal(attempts.filter(result => result.status === "allocation_conflict").length, 1);
        assert.ok(await store.findActiveAllocation("psz-account-concurrent"));
      });

      await t.test("expired allocations are not returned and can be replaced", async () => {
        await pool.query(
          "UPDATE match_allocations SET expires_at = clock_timestamp() - interval '1 second' " +
          "WHERE allocation_request_id = $1",
          ["allocation-request-1"],
        );
        assert.equal(await store.findActiveAllocation("psz-account-1"), null);
        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "allocation-request-3",
          accountId: "psz-account-1",
          matchId: "match-3",
          serverInstanceId: "PS-10003",
          expiresAtSeconds: now + 120,
        }), { status: "created" });
        assert.equal((await store.findActiveAllocation("psz-account-1"))?.matchId, "match-3");
      });
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);
