import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresSessionRateLimiter } from "./postgres-session-rate-limiter.js";

const databaseUrl = process.env.DATABASE_URL;
test("PostgreSQL session limiter atomically applies account and client thresholds", { skip: !databaseUrl }, async () => {
  const schema = "psz_session_rate_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({ connectionString: databaseUrl, max: 4, options: "-c search_path=" + schema });
  try {
    await pool.query(await readFile(new URL("../migrations/013_session_rate_limits.sql", import.meta.url), "utf8"));
    await pool.query(await readFile(new URL("../migrations/021_session_admission_rate_limit.sql", import.meta.url), "utf8"));
    await pool.query(await readFile(new URL("../migrations/028_matchmaking_tickets.sql", import.meta.url), "utf8"));
    const limiter = new PostgresSessionRateLimiter(pool, {
      getTrustedClientKey: request => request.headers.get("x-test-client") ?? "",
      maxRotatePerAccount: 2, maxRotatePerClient: 10,
      clientKeyHashPepper: "session-rate-limit-test-pepper-32-bytes",
    });
    const request = new Request("https://api.example", { headers: { "x-test-client": "client-a" } });
    const input = { accountId: "account-a", action: "rotate" as const, request };
    assert.equal(await limiter.consume(input), true);
    assert.equal(await limiter.consume(input), true);
    assert.equal(await limiter.consume(input), false);
    const rows = await pool.query("SELECT scope_type, request_count FROM session_rate_limit_buckets ORDER BY scope_type");
    assert.equal(rows.rowCount, 2);
    assert.deepEqual(rows.rows.map(row => row.scope_type), ["account", "client"]);
    assert.deepEqual(rows.rows.map(row => row.request_count), [3, 3]);
    const admissionInput = { accountId: "account-a", action: "admission" as const, request };
    assert.equal(await limiter.consume(admissionInput), true);
    const admissionRows = await pool.query("SELECT count(*)::int AS count FROM session_rate_limit_buckets WHERE action = $1", ["admission"]);
    assert.equal(admissionRows.rows[0]?.count, 2);
    const matchmakingInput = { accountId: "account-a", action: "matchmaking" as const, request };
    assert.equal(await limiter.consume(matchmakingInput), true);
    const matchmakingRows = await pool.query("SELECT count(*)::int AS count FROM session_rate_limit_buckets WHERE action = $1", ["matchmaking"]);
    assert.equal(matchmakingRows.rows[0]?.count, 2);
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
