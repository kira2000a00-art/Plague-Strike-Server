import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresSessionStore } from "./postgres-session-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL session token rotation is atomic and detects reuse", { skip: !databaseUrl }, async () => {
  const schema = "psz_session_test_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({ connectionString: databaseUrl, max: 6, options: "-c search_path=" + schema });

  try {
    for (const migrationName of ["009_account_sessions.sql", "010_session_token_rotation.sql"]) {
      const migration = await readFile(new URL("../migrations/" + migrationName, import.meta.url), "utf8");
      await pool.query(migration);
    }
    const store = new PostgresSessionStore(pool);
    const issuedAt = new Date();
    const sessionId = randomUUID();
    const oldHash = "a".repeat(64);
    const nextHash = "b".repeat(64);
    await store.create({
      id: sessionId, accountId: "account-pg", tokenHash: oldHash,
      createdAt: issuedAt, expiresAt: new Date(issuedAt.getTime() + 60_000),
      absoluteExpiresAt: new Date(issuedAt.getTime() + 300_000),
    });

    const rotated = await store.rotate({
      id: sessionId, oldTokenHash: oldHash, newTokenHash: nextHash,
      now: new Date(), expiresAt: new Date(Date.now() + 120_000),
    });
    assert.equal(rotated, true);
    assert.equal(await store.rotate({
      id: sessionId, oldTokenHash: oldHash, newTokenHash: "c".repeat(64),
      now: new Date(), expiresAt: new Date(Date.now() + 120_000),
    }), false);

    const active = await pool.query(
      "SELECT token_hash FROM account_sessions WHERE id = $1 AND revoked_at IS NULL",
      [sessionId],
    );
    assert.equal(active.rows[0]?.token_hash, nextHash);

    const tokenHistory = await pool.query(
      "SELECT consumed_at IS NOT NULL AS consumed, replaced_by_hash FROM account_session_tokens WHERE token_hash = $1",
      [oldHash],
    );
    assert.equal(tokenHistory.rows[0]?.consumed, true);
    assert.equal(tokenHistory.rows[0]?.replaced_by_hash, nextHash);

    // A later request presenting the old token must revoke the current session.
    assert.equal(await store.findActiveByTokenHash(oldHash, new Date()), null);
    const revoked = await pool.query("SELECT revoked_at FROM account_sessions WHERE id = $1", [sessionId]);
    assert.ok(revoked.rows[0]?.revoked_at);
    assert.equal(await store.findActiveByTokenHash(nextHash, new Date()), null);

    // Logout authenticated with the old token must still win if rotation commits
    // between the authentication lookup and the revoke UPDATE.
    const raceSessionId = randomUUID();
    const raceOldHash = "d".repeat(64);
    const raceNewHash = "e".repeat(64);
    const raceNow = new Date();
    await store.create({
      id: raceSessionId, accountId: "account-logout-race", tokenHash: raceOldHash,
      createdAt: raceNow, expiresAt: new Date(raceNow.getTime() + 60_000),
      absoluteExpiresAt: new Date(raceNow.getTime() + 300_000),
    });
    const authenticated = await store.findActiveByTokenHash(raceOldHash, new Date());
    assert.ok(authenticated);
    assert.equal(await store.rotate({
      id: raceSessionId, oldTokenHash: raceOldHash, newTokenHash: raceNewHash,
      now: new Date(), expiresAt: new Date(Date.now() + 120_000),
    }), true);
    assert.equal(await store.revoke({
      id: raceSessionId, tokenHash: raceOldHash, now: new Date(),
    }), true);
    const raceRevoked = await pool.query(
      "SELECT revoked_at FROM account_sessions WHERE id = $1",
      [raceSessionId],
    );
    assert.ok(raceRevoked.rows[0]?.revoked_at);

    // Race authentication of the old token against rotation on separate pool
    // connections. Both paths must use the same parent-session -> token lock order.
    for (let i = 0; i < 12; i++) {
      const concurrentSessionId = randomUUID();
      const concurrentOldHash = i.toString(16).padStart(2, "0").repeat(32);
      const concurrentNewHash = (i + 128).toString(16).padStart(2, "0").repeat(32);
      const concurrentNow = new Date();
      await store.create({
        id: concurrentSessionId, accountId: "account-lock-order-" + i,
        tokenHash: concurrentOldHash, createdAt: concurrentNow,
        expiresAt: new Date(concurrentNow.getTime() + 60_000),
        absoluteExpiresAt: new Date(concurrentNow.getTime() + 300_000),
      });
      const concurrentResults = await Promise.all([
        store.findActiveByTokenHash(concurrentOldHash, new Date()),
        store.rotate({
          id: concurrentSessionId, oldTokenHash: concurrentOldHash,
          newTokenHash: concurrentNewHash, now: new Date(),
          expiresAt: new Date(Date.now() + 120_000),
        }),
      ]);
      assert.ok(concurrentResults[0] === null || concurrentResults[0]?.tokenHash === concurrentOldHash);
      assert.equal(typeof concurrentResults[1], "boolean");
      const concurrentState = await pool.query(
        "SELECT token_hash, revoked_at FROM account_sessions WHERE id = $1",
        [concurrentSessionId],
      );
      assert.ok(
        concurrentState.rows[0]?.revoked_at ||
        concurrentState.rows[0]?.token_hash === concurrentOldHash ||
        concurrentState.rows[0]?.token_hash === concurrentNewHash,
      );
    }

    assert.equal(await store.extend({
      id: raceSessionId, tokenHash: raceNewHash, now: new Date(),
      expiresAt: new Date(Date.now() + 240_000),
    }), false, "revoked sessions must not be extended");

    // An out-of-order older renewal must never shorten a newer expiration.
    const extendSessionId = randomUUID();
    const extendHash = "f".repeat(64);
    const extendNow = new Date();
    const absoluteExpiry = new Date(extendNow.getTime() + 300_000);
    await store.create({
      id: extendSessionId, accountId: "account-extend-race", tokenHash: extendHash,
      createdAt: extendNow, expiresAt: new Date(extendNow.getTime() + 60_000),
      absoluteExpiresAt: absoluteExpiry,
    });
    const newerExpiry = new Date(extendNow.getTime() + 180_000);
    assert.equal(await store.extend({
      id: extendSessionId, tokenHash: extendHash, now: extendNow, expiresAt: newerExpiry,
    }), true);
    assert.equal(await store.extend({
      id: extendSessionId, tokenHash: extendHash, now: extendNow,
      expiresAt: new Date(extendNow.getTime() + 120_000),
    }), true);
    const extended = await pool.query(
      "SELECT expires_at, absolute_expires_at FROM account_sessions WHERE id = $1",
      [extendSessionId],
    );
    assert.equal(new Date(extended.rows[0].expires_at).getTime(), newerExpiry.getTime());
    assert.ok(new Date(extended.rows[0].expires_at) <= new Date(extended.rows[0].absolute_expires_at));
    assert.equal(await store.extend({
      id: extendSessionId, tokenHash: extendHash, now: extendNow,
      expiresAt: new Date(extendNow.getTime() + 600_000),
    }), true);
    const capped = await pool.query(
      "SELECT expires_at, absolute_expires_at FROM account_sessions WHERE id = $1",
      [extendSessionId],
    );
    assert.equal(
      new Date(capped.rows[0].expires_at).getTime(),
      new Date(capped.rows[0].absolute_expires_at).getTime(),
      "renewal must never exceed the absolute session lifetime",
    );

    // Rotation based on an earlier authentication snapshot must not shorten
    // an expiry already extended by a concurrent request.
    const rotationExpirySessionId = randomUUID();
    const rotationOldHash = "1".repeat(64);
    const rotationNewHash = "2".repeat(64);
    const rotationNow = new Date();
    const rotationExtendedExpiry = new Date(rotationNow.getTime() + 180_000);
    await store.create({
      id: rotationExpirySessionId, accountId: "account-rotation-expiry",
      tokenHash: rotationOldHash, createdAt: rotationNow,
      expiresAt: new Date(rotationNow.getTime() + 60_000),
      absoluteExpiresAt: new Date(rotationNow.getTime() + 300_000),
    });
    assert.equal(await store.extend({
      id: rotationExpirySessionId, tokenHash: rotationOldHash,
      now: rotationNow, expiresAt: rotationExtendedExpiry,
    }), true);
    assert.equal(await store.rotate({
      id: rotationExpirySessionId, oldTokenHash: rotationOldHash,
      newTokenHash: rotationNewHash, now: rotationNow,
      expiresAt: new Date(rotationNow.getTime() + 120_000),
    }), true);
    const afterRotation = await pool.query(
      "SELECT expires_at FROM account_sessions WHERE id = $1",
      [rotationExpirySessionId],
    );
    assert.equal(
      new Date(afterRotation.rows[0].expires_at).getTime(),
      rotationExtendedExpiry.getTime(),
    );

    // Expiry cleanup must remove the parent and the complete token history
    // through the FK cascade, without touching a live session.
    const cleanupSessionId = randomUUID();
    const cleanupOldHash = "3".repeat(64);
    const cleanupCurrentHash = "4".repeat(64);
    const cleanupCreatedAt = new Date(Date.now() - 20_000);
    await store.create({
      id: cleanupSessionId, accountId: "account-cleanup",
      tokenHash: cleanupOldHash, createdAt: cleanupCreatedAt,
      expiresAt: new Date(Date.now() - 10_000),
      absoluteExpiresAt: new Date(Date.now() - 5_000),
    });
    const cleanupClient = await pool.connect();
    try {
      await cleanupClient.query("BEGIN");
      await cleanupClient.query(
        "UPDATE account_session_tokens SET consumed_at = $2, replaced_by_hash = $3 WHERE token_hash = $1",
        [cleanupOldHash, new Date(Date.now() - 9_000), cleanupCurrentHash],
      );
      await cleanupClient.query(
        "INSERT INTO account_session_tokens (token_hash, session_id, issued_at) VALUES ($1, $2, $3)",
        [cleanupCurrentHash, cleanupSessionId, new Date(Date.now() - 8_000)],
      );
      await cleanupClient.query(
        "UPDATE account_sessions SET token_hash = $2 WHERE id = $1",
        [cleanupSessionId, cleanupCurrentHash],
      );
      await cleanupClient.query("COMMIT");
    } catch (error) {
      await cleanupClient.query("ROLLBACK");
      throw error;
    } finally {
      cleanupClient.release();
    }
    assert.ok(await store.cleanupExpired(0) >= 1, "cleanup must delete at least the expired fixture");
    const cleanedParent = await pool.query(
      "SELECT id FROM account_sessions WHERE id = $1",
      [cleanupSessionId],
    );
    const cleanedHistory = await pool.query(
      "SELECT token_hash FROM account_session_tokens WHERE session_id = $1",
      [cleanupSessionId],
    );
    assert.equal(cleanedParent.rowCount, 0);
    assert.equal(cleanedHistory.rowCount, 0);
    const liveParent = await pool.query(
      "SELECT id FROM account_sessions WHERE id = $1",
      [extendSessionId],
    );
    assert.equal(liveParent.rowCount, 1);
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});

for (const operation of ["create", "findActiveByTokenHash", "rotate"] as const) {
  test("session " + operation + " destroys a connection when rollback fails", async () => {
    const operationError = new Error("simulated session query failure");
    const rollbackError = new Error("simulated session rollback failure");
    let releasedWith: Error | undefined;
    const client = {
      async query(sql: string) {
        if (sql === "BEGIN") return { rows: [], rowCount: 0 };
        if (sql === "ROLLBACK") throw rollbackError;
        throw operationError;
      },
      release(error?: Error) { releasedWith = error; },
    };
    const store = new PostgresSessionStore({
      connect: async () => client,
    } as unknown as Pool);

    const result = operation === "create"
      ? store.create({
          id: randomUUID(), accountId: "account-a", tokenHash: "a".repeat(64),
          createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
          absoluteExpiresAt: new Date(Date.now() + 300_000),
        })
      : operation === "findActiveByTokenHash"
        ? store.findActiveByTokenHash("a".repeat(64), new Date())
        : store.rotate({
            id: randomUUID(), oldTokenHash: "a".repeat(64), newTokenHash: "b".repeat(64),
            now: new Date(), expiresAt: new Date(Date.now() + 60_000),
          });

    await assert.rejects(result, error => error === operationError);
    assert.equal(releasedWith, rollbackError);
  });
}


for (const committed of [true, false]) {
  test("session rotation resolves an uncertain COMMIT acknowledgement (committed=" + committed + ")", async () => {
    const commitError = new Error("simulated lost COMMIT acknowledgement");
    let releasedWith: Error | undefined;
    const client = {
      async query(sql: string) {
        if (sql === "BEGIN") return { rows: [], rowCount: 0 };
        if (sql.startsWith("SELECT id FROM account_sessions")) return { rows: [{ id: "session-a" }], rowCount: 1 };
        if (sql.startsWith("SELECT token_hash FROM account_session_tokens")) return { rows: [{ token_hash: "a".repeat(64) }], rowCount: 1 };
        if (sql.startsWith("UPDATE account_session_tokens")) return { rows: [], rowCount: 1 };
        if (sql.startsWith("INSERT INTO account_session_tokens")) return { rows: [], rowCount: 1 };
        if (sql.startsWith("UPDATE account_sessions SET token_hash")) return { rows: [], rowCount: 1 };
        if (sql === "COMMIT") throw commitError;
        throw new Error("Unexpected SQL in rotation test: " + sql);
      },
      release(error?: Error) { releasedWith = error; },
    };
    const pool = {
      connect: async () => client,
      async query() {
        return { rows: [{ committed }], rowCount: 1 };
      },
    } as unknown as Pool;
    const store = new PostgresSessionStore(pool);
    const input = {
      id: "session-a", oldTokenHash: "a".repeat(64), newTokenHash: "b".repeat(64),
      now: new Date(), expiresAt: new Date(Date.now() + 60_000),
    };

    if (committed) {
      assert.equal(await store.rotate(input), true);
    } else {
      await assert.rejects(store.rotate(input), error => error === commitError);
    }
    assert.equal(releasedWith, commitError);
  });
}

for (const created of [true, false]) {
  test("session creation resolves an uncertain COMMIT acknowledgement (created=" + created + ")", async () => {
    const commitError = new Error("simulated lost session-create COMMIT acknowledgement");
    let releasedWith: Error | undefined;
    const client = {
      async query(sql: string) {
        if (sql === "BEGIN") return { rows: [], rowCount: 0 };
        if (sql.startsWith("INSERT INTO account_sessions")) return { rows: [], rowCount: 1 };
        if (sql.startsWith("INSERT INTO account_session_tokens")) return { rows: [], rowCount: 1 };
        if (sql === "COMMIT") throw commitError;
        throw new Error("Unexpected SQL in session-create test: " + sql);
      },
      release(error?: Error) { releasedWith = error; },
    };
    const pool = {
      connect: async () => client,
      async query() { return { rows: [{ created }], rowCount: 1 }; },
    } as unknown as Pool;
    const store = new PostgresSessionStore(pool);
    const issuedAt = new Date();
    const session = {
      id: randomUUID(), accountId: "account-create-commit",
      tokenHash: "9".repeat(64), createdAt: issuedAt,
      expiresAt: new Date(issuedAt.getTime() + 60_000),
      absoluteExpiresAt: new Date(issuedAt.getTime() + 300_000),
    };

    if (created) {
      await store.create(session);
    } else {
      await assert.rejects(store.create(session), error => error === commitError);
    }
    assert.equal(releasedWith, commitError);
  });
}


test("session creation reconciliation accepts an original token already rotated after COMMIT", async () => {
  const commitError = new Error("simulated lost session-create COMMIT acknowledgement");
  let verificationSql = "";
  let verificationValues: unknown[] = [];
  const client = {
    async query(sql: string) {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql.startsWith("INSERT INTO account_sessions")) return { rows: [], rowCount: 1 };
      if (sql.startsWith("INSERT INTO account_session_tokens")) return { rows: [], rowCount: 1 };
      if (sql === "COMMIT") throw commitError;
      throw new Error("Unexpected SQL in rotated-create test: " + sql);
    },
    release(error?: Error) { assert.equal(error, commitError); },
  };
  const pool = {
    connect: async () => client,
    async query(sql: string, values: unknown[]) {
      verificationSql = sql;
      verificationValues = values;
      // The original token remains in history, while account_sessions.token_hash
      // has already moved to a replacement token.
      return { rows: [{ created: true }], rowCount: 1 };
    },
  } as unknown as Pool;
  const store = new PostgresSessionStore(pool);
  const issuedAt = new Date();
  const session = {
    id: randomUUID(), accountId: "account-create-rotated",
    tokenHash: "8".repeat(64), createdAt: issuedAt,
    expiresAt: new Date(issuedAt.getTime() + 60_000),
    absoluteExpiresAt: new Date(issuedAt.getTime() + 300_000),
  };
  await store.create(session);
  assert.match(verificationSql, /t\\.token_hash = \\$3/);
  assert.doesNotMatch(verificationSql, /t\\.token_hash = s\\.token_hash/);
  assert.deepEqual(verificationValues, [session.id, session.accountId, session.tokenHash, issuedAt]);
});
