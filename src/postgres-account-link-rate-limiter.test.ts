import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresAccountLinkRateLimiter } from "./postgres-account-link-rate-limiter.js";

const databaseUrl = process.env.DATABASE_URL;

test(
  "PostgreSQL account-link limiter enforces atomic account and client limits",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_link_rate_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 12,
      options: "-c search_path=" + schema,
    });

    try {
      const migration = await readFile(
        new URL("../migrations/008_account_link_rate_limits.sql", import.meta.url),
        "utf8",
      );
      await pool.query(migration);

      const request = new Request("https://api.example/v1/account-links/challenges", {
        method: "POST",
      });
      const sharedClient = new PostgresAccountLinkRateLimiter(pool, {
        getTrustedClientKey: () => "trusted-client-a",
        maxStartsPerAccount: 5,
        maxStartsPerClient: 100,
      });

      const concurrent = await Promise.all(
        Array.from({ length: 20 }, () => sharedClient.consume({
          accountId: "psz-account-concurrent",
          action: "start",
          request,
        })),
      );
      assert.equal(concurrent.filter(Boolean).length, 5);

      const accountLimitedA = new PostgresAccountLinkRateLimiter(pool, {
        getTrustedClientKey: () => "trusted-client-b1",
        maxStartsPerAccount: 1,
        maxStartsPerClient: 100,
      });
      const accountLimitedB = new PostgresAccountLinkRateLimiter(pool, {
        getTrustedClientKey: () => "trusted-client-b2",
        maxStartsPerAccount: 1,
        maxStartsPerClient: 100,
      });
      assert.equal(await accountLimitedA.consume({
        accountId: "psz-account-cross-client",
        action: "start",
        request,
      }), true);
      assert.equal(await accountLimitedB.consume({
        accountId: "psz-account-cross-client",
        action: "start",
        request,
      }), false);

      const clientLimitedA = new PostgresAccountLinkRateLimiter(pool, {
        getTrustedClientKey: () => "trusted-client-shared",
        maxStartsPerAccount: 10,
        maxStartsPerClient: 1,
      });
      const clientLimitedB = new PostgresAccountLinkRateLimiter(pool, {
        getTrustedClientKey: () => "trusted-client-shared",
        maxStartsPerAccount: 10,
        maxStartsPerClient: 1,
      });
      assert.equal(await clientLimitedA.consume({
        accountId: "psz-account-client-one",
        action: "start",
        request,
      }), true);
      assert.equal(await clientLimitedB.consume({
        accountId: "psz-account-client-two",
        action: "start",
        request,
      }), false);

      const cleanupLimiter = new PostgresAccountLinkRateLimiter(pool, {
        getTrustedClientKey: () => "trusted-client-cleanup",
      });
      await pool.query(
        "INSERT INTO account_link_rate_limit_buckets " +
        "(scope_type, scope_hash, action, window_started_at, request_count) " +
        "VALUES ('account', $1, 'start', clock_timestamp() - interval '2 days', 1)",
        ["f".repeat(64)],
      );
      assert.equal(await cleanupLimiter.cleanupExpiredBuckets(86_400), 1);
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);

test("PostgreSQL rate limiter rejects unsafe configuration and missing trusted client keys", async () => {
  const pool = new Pool({ connectionString: databaseUrl ?? "postgres://unused:unused@127.0.0.1:1/unused" });
  try {
    assert.throws(() => new PostgresAccountLinkRateLimiter(pool, {
      getTrustedClientKey: () => "client",
      windowSeconds: 1,
    }));
    const limiter = new PostgresAccountLinkRateLimiter(pool, {
      getTrustedClientKey: () => "",
    });
    await assert.rejects(() => limiter.consume({
      accountId: "psz-account-1",
      action: "start",
      request: new Request("https://api.example"),
    }));
  } finally {
    await pool.end();
  }
});
