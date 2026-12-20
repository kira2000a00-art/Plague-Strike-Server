import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresSteamAuthRateLimiter } from "./postgres-steam-auth-rate-limiter.js";

const databaseUrl = process.env.DATABASE_URL;
const pepper = "test-steam-auth-rate-limit-pepper-32-bytes";

test("PostgreSQL Steam auth rate limiter atomically limits and hashes client keys", { skip: !databaseUrl }, async () => {
  const schema = "psz_steam_rate_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({ connectionString: databaseUrl, max: 4, options: "-c search_path=" + schema });
  try {
    await pool.query(await readFile(new URL("../migrations/012_steam_auth_rate_limits.sql", import.meta.url), "utf8"));
    const limiter = new PostgresSteamAuthRateLimiter(pool, {
      getTrustedClientKey: request => request.headers.get("x-test-client") ?? "",
      windowSeconds: 60,
      maxRequestsPerClient: 2,
      clientKeyHashPepper: pepper,
    });
    const request = new Request("https://api.example/v1/auth/steam", { headers: { "x-test-client": "test-client-1" } });
    assert.equal(await limiter.consume(request), true);
    assert.equal(await limiter.consume(request), true);
    assert.equal(await limiter.consume(request), false);

    const rows = await pool.query("SELECT client_hash, request_count FROM steam_auth_rate_limit_buckets");
    assert.equal(rows.rowCount, 1);
    assert.match(rows.rows[0]!.client_hash, /^[0-9a-f]{64}$/);
    assert.notEqual(rows.rows[0]!.client_hash, "test-client-1");
    assert.equal(rows.rows[0]!.request_count, 3);

    assert.throws(() => new PostgresSteamAuthRateLimiter(pool, {
      getTrustedClientKey: () => "x", clientKeyHashPepper: "short",
    }));
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
