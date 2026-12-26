import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresAccountIdentityLinkStore } from "./postgres-account-identity-link-store.js";
import { PostgresMobileAuthChallengeStore } from "./postgres-mobile-auth-challenge-store.js";
import { PostgresOidcAccountStore } from "./postgres-oidc-account-store.js";

const databaseUrl = process.env.DATABASE_URL;

test(
  "PostgreSQL account identity linking atomically consumes a session-bound challenge and audits the link",
  { skip: !databaseUrl },
  async () => {
    const schema = "psz_account_link_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 4,
      options: "-c search_path=" + schema,
    });

    try {
      for (const migrationName of [
        "005_account_platform_identities.sql",
        "006_account_identity_linking.sql",
        "007_account_link_provider_binding.sql",
        "018_mobile_identity_providers.sql",
        "019_mobile_auth_challenges.sql",
        "020_account_identity_unlinking.sql",
      ]) {
        const migration = await readFile(
          new URL("../migrations/" + migrationName, import.meta.url),
          "utf8",
        );
        await pool.query(migration);
      }

      await pool.query("CREATE TABLE accounts (account_id TEXT PRIMARY KEY)");
      const mobileChallenges = new PostgresMobileAuthChallengeStore(pool);
      const mobileChallenge = await mobileChallenges.create("apple", "n".repeat(43));
      assert.equal(mobileChallenge.provider, "apple");
      assert.equal((await mobileChallenges.findActive({
        challengeId: mobileChallenge.challengeId,
        provider: "apple",
      }))?.nonce, "n".repeat(43));
      assert.equal(await mobileChallenges.consume({
        challengeId: mobileChallenge.challengeId,
        provider: "apple",
        nonce: "n".repeat(43),
      }), true);
      assert.equal(await mobileChallenges.consume({
        challengeId: mobileChallenge.challengeId,
        provider: "apple",
        nonce: "n".repeat(43),
      }), false);
      assert.equal(await mobileChallenges.findActive({
        challengeId: mobileChallenge.challengeId,
        provider: "apple",
      }), null);
      const oidcAccounts = new PostgresOidcAccountStore(pool);
      const appleAccount = await oidcAccounts.findOrCreate({
        proposedAccountId: "psz-apple-account",
        provider: "apple",
        providerSubject: "apple-subject-1",
      });
      assert.deepEqual(appleAccount, { accountId: "psz-apple-account", created: true });
      assert.deepEqual(await oidcAccounts.findOrCreate({
        proposedAccountId: "psz-apple-account-race",
        provider: "apple",
        providerSubject: "apple-subject-1",
      }), { accountId: "psz-apple-account", created: false });
      assert.deepEqual(await oidcAccounts.findOrCreate({
        proposedAccountId: "psz-google-account",
        provider: "google",
        providerSubject: "google-subject-1",
      }), { accountId: "psz-google-account", created: true });

      const store = new PostgresAccountIdentityLinkStore(pool);
      const token = "b".repeat(32);
      const tokenHash = createHash("sha256").update(token).digest();
      const challengeId = randomUUID();
      const sessionHash = "a".repeat(64);

      await store.createChallenge({
        challengeId,
        tokenHash,
        accountId: "psz-account-1",
        sessionBindingHash: sessionHash,
        provider: "steam",
        expiresAt: new Date(Date.now() + 60_000),
      });

      assert.deepEqual(await store.completeLink({
        challengeId,
        tokenHash,
        accountId: "psz-account-1",
        sessionBindingHash: "c".repeat(64),
        provider: "steam",
        providerSubject: "76561198000000001",
      }), { status: "challenge_invalid" });

      assert.deepEqual(await store.completeLink({
        challengeId,
        tokenHash,
        accountId: "psz-account-1",
        sessionBindingHash: sessionHash,
        provider: "eos",
        providerSubject: "eos-subject-should-not-link",
      }), { status: "challenge_invalid" });

      assert.deepEqual(await store.completeLink({
        challengeId,
        tokenHash,
        accountId: "psz-account-1",
        sessionBindingHash: sessionHash,
        provider: "steam",
        providerSubject: "76561198000000001",
      }), { status: "linked" });

      assert.deepEqual(await store.completeLink({
        challengeId,
        tokenHash,
        accountId: "psz-account-1",
        sessionBindingHash: sessionHash,
        provider: "steam",
        providerSubject: "76561198000000001",
      }), { status: "challenge_invalid" });

      const linked = await pool.query(
        "SELECT account_id FROM account_platform_identities " +
        "WHERE provider = 'steam' AND provider_subject = $1",
        ["76561198000000001"],
      );
      assert.equal(linked.rows[0]?.account_id, "psz-account-1");

      const listedIdentities = await store.listLinkedIdentities("psz-account-1");
      assert.equal(listedIdentities.length, 1);
      assert.deepEqual(Object.keys(listedIdentities[0] ?? {}).sort(), ["linkedAt", "provider"]);
      assert.equal(listedIdentities[0]?.provider, "steam");
      assert.ok(Number.isFinite(Date.parse(listedIdentities[0]?.linkedAt ?? "")));
      assert.equal(
        new Date(listedIdentities[0]?.linkedAt ?? "").toISOString(),
        listedIdentities[0]?.linkedAt,
      );
      assert.deepEqual(
        await store.findLinkedIdentity("psz-account-1", "steam"),
        { provider: "steam", providerSubject: "76561198000000001" },
      );
      assert.equal(await store.findLinkedIdentity("psz-account-1", "eos"), null);
      await assert.rejects(
        () => store.findLinkedIdentity("client supplied account", "steam"),
        /Invalid account identity lookup/,
      );

      const audit = await pool.query(
        "SELECT count(*)::int AS count FROM account_identity_audit_events " +
        "WHERE challenge_id = $1 AND action = 'linked'",
        [challengeId],
      );
      assert.equal(audit.rows[0]?.count, 1);

      // Add a second sign-in identity, then unlink it with fresh provider proof.
      await pool.query(
        "INSERT INTO account_platform_identities (provider, provider_subject, account_id) " +
        "VALUES ('apple', 'apple-subject-for-unlink', 'psz-account-1')",
      );
      const unlinkChallengeId = randomUUID();
      const unlinkTokenHash = createHash("sha256").update("unlink-token-1").digest();
      await store.createUnlinkChallenge({
        challengeId: unlinkChallengeId,
        tokenHash: unlinkTokenHash,
        accountId: "psz-account-1",
        sessionBindingHash: sessionHash,
        provider: "apple",
        expiresAt: new Date(Date.now() + 60_000),
      });
      assert.deepEqual(await store.completeUnlink({
        challengeId: unlinkChallengeId,
        tokenHash: unlinkTokenHash,
        accountId: "psz-account-1",
        sessionBindingHash: sessionHash,
        provider: "apple",
        providerSubject: "apple-subject-for-unlink",
        usableLoginProviders: ["steam", "apple", "google"],
      }), { status: "unlinked" });
      assert.equal(await store.findLinkedIdentity("psz-account-1", "apple"), null);
      assert.deepEqual(await store.completeUnlink({
        challengeId: unlinkChallengeId,
        tokenHash: unlinkTokenHash,
        accountId: "psz-account-1",
        sessionBindingHash: sessionHash,
        provider: "apple",
        providerSubject: "apple-subject-for-unlink",
        usableLoginProviders: ["steam", "apple", "google"],
      }), { status: "challenge_invalid" });
      const unlinkAudit = await pool.query(
        "SELECT count(*)::int AS count FROM account_identity_audit_events " +
        "WHERE challenge_id = $1 AND action = 'unlinked' AND provider_subject = $2",
        [unlinkChallengeId, "apple-subject-for-unlink"],
      );
      assert.equal(unlinkAudit.rows[0]?.count, 1);

      // A legacy EOS identity is not an enabled sign-in method in this runtime.
      // It must not allow the final configured login identity to be removed.
      await pool.query(
        "INSERT INTO account_platform_identities (provider, provider_subject, account_id) " +
        "VALUES ('eos', 'legacy-eos-subject', 'psz-account-1')",
      );
      const lastIdentityChallengeId = randomUUID();
      const lastIdentityTokenHash = createHash("sha256").update("unlink-token-last").digest();
      await store.createUnlinkChallenge({
        challengeId: lastIdentityChallengeId,
        tokenHash: lastIdentityTokenHash,
        accountId: "psz-account-1",
        sessionBindingHash: sessionHash,
        provider: "steam",
        expiresAt: new Date(Date.now() + 60_000),
      });
      assert.deepEqual(await store.completeUnlink({
        challengeId: lastIdentityChallengeId,
        tokenHash: lastIdentityTokenHash,
        accountId: "psz-account-1",
        sessionBindingHash: sessionHash,
        provider: "steam",
        providerSubject: "76561198000000001",
        usableLoginProviders: ["steam", "apple", "google"],
      }), { status: "last_identity" });
      assert.deepEqual(
        await store.findLinkedIdentity("psz-account-1", "steam"),
        { provider: "steam", providerSubject: "76561198000000001" },
      );

      // Two independently valid unlink challenges for the same provider must
      // serialize: exactly one can remove the identity and write an audit event.
      await pool.query(
        "INSERT INTO account_platform_identities (provider, provider_subject, account_id) " +
        "VALUES ('google', 'google-subject-for-concurrent-unlink', 'psz-account-1')",
      );
      const concurrentUnlinkIds = [randomUUID(), randomUUID()];
      const concurrentUnlinkTokens = ["concurrent-unlink-a", "concurrent-unlink-b"].map(value =>
        createHash("sha256").update(value).digest(),
      );
      for (let index = 0; index < concurrentUnlinkIds.length; index++) {
        await store.createUnlinkChallenge({
          challengeId: concurrentUnlinkIds[index]!,
          tokenHash: concurrentUnlinkTokens[index]!,
          accountId: "psz-account-1",
          sessionBindingHash: sessionHash,
          provider: "google",
          expiresAt: new Date(Date.now() + 60_000),
        });
      }
      const concurrentUnlinkResults = await Promise.all(concurrentUnlinkIds.map((id, index) =>
        store.completeUnlink({
          challengeId: id,
          tokenHash: concurrentUnlinkTokens[index]!,
          accountId: "psz-account-1",
          sessionBindingHash: sessionHash,
          provider: "google",
          providerSubject: "google-subject-for-concurrent-unlink",
          usableLoginProviders: ["steam", "apple", "google"],
        })
      ));
      assert.deepEqual(
        concurrentUnlinkResults.map(result => result.status).sort(),
        ["identity_missing", "unlinked"],
      );
      assert.equal(await store.findLinkedIdentity("psz-account-1", "google"), null);
      const concurrentUnlinkAudit = await pool.query(
        "SELECT count(*)::int AS count FROM account_identity_audit_events " +
        "WHERE provider_subject = $1 AND action = 'unlinked'",
        ["google-subject-for-concurrent-unlink"],
      );
      assert.equal(concurrentUnlinkAudit.rows[0]?.count, 1);

      const conflictChallengeId = randomUUID();
      const conflictTokenHash = createHash("sha256").update("c".repeat(32)).digest();
      await store.createChallenge({
        challengeId: conflictChallengeId,
        tokenHash: conflictTokenHash,
        accountId: "psz-account-2",
        sessionBindingHash: sessionHash,
        provider: "steam",
        expiresAt: new Date(Date.now() + 60_000),
      });

      assert.deepEqual(await store.completeLink({
        challengeId: conflictChallengeId,
        tokenHash: conflictTokenHash,
        accountId: "psz-account-2",
        sessionBindingHash: sessionHash,
        provider: "steam",
        providerSubject: "76561198000000001",
      }), { status: "identity_conflict" });

      const consumedConflictChallenge = await pool.query(
        "SELECT consumed_at IS NOT NULL AS consumed FROM account_identity_link_challenges " +
        "WHERE challenge_id = $1",
        [conflictChallengeId],
      );
      assert.equal(consumedConflictChallenge.rows[0]?.consumed, true);
      assert.deepEqual(await store.completeLink({
        challengeId: conflictChallengeId,
        tokenHash: conflictTokenHash,
        accountId: "psz-account-2",
        sessionBindingHash: sessionHash,
        provider: "steam",
        providerSubject: "76561198000000001",
      }), { status: "challenge_invalid" });

      const conflictAudit = await pool.query(
        "SELECT count(*)::int AS count FROM account_identity_audit_events " +
        "WHERE challenge_id = $1",
        [conflictChallengeId],
      );
      assert.equal(conflictAudit.rows[0]?.count, 0);

      const expiredChallengeId = randomUUID();
      await pool.query(
        "INSERT INTO account_identity_link_challenges " +
        "(challenge_id, token_hash, account_id, session_binding_hash, provider, created_at, expires_at) " +
        "VALUES ($1, $2, $3, $4, 'steam', clock_timestamp() - interval '2 days', " +
        "clock_timestamp() - interval '1 day')",
        [expiredChallengeId, createHash("sha256").update("expired-token").digest(),
          "psz-account-expired", sessionHash],
      );
      assert.equal(await store.cleanupExpiredChallenges(60), 1);
      const expiredRows = await pool.query(
        "SELECT count(*)::int AS count FROM account_identity_link_challenges WHERE challenge_id = $1",
        [expiredChallengeId],
      );
      assert.equal(expiredRows.rows[0]?.count, 0);
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);

test("account identity linking discards its client when rollback fails", async () => {
  const operationError = new Error("simulated identity challenge query failure");
  const rollbackError = new Error("simulated rollback failure");
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN" || sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT challenge_id FROM account_identity_link_challenges")) throw operationError;
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL in identity-link test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresAccountIdentityLinkStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.completeLink({
    challengeId: randomUUID(), tokenHash: Buffer.alloc(32), accountId: "fault-account",
    sessionBindingHash: "a".repeat(64), provider: "steam", providerSubject: "fault-subject",
  }), error => error === operationError);
  assert.equal(releasedWith, rollbackError);
});

test("account identity linking normally releases its client after rollback", async () => {
  const operationError = new Error("simulated identity challenge query failure");
  let releaseCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN" || sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT challenge_id FROM account_identity_link_challenges")) throw operationError;
      if (sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      throw new Error("Unexpected SQL in identity-link test: " + sql);
    },
    release: (error?: Error) => { releaseCalls += 1; releasedWith = error; },
  };
  const store = new PostgresAccountIdentityLinkStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.completeLink({
    challengeId: randomUUID(), tokenHash: Buffer.alloc(32), accountId: "fault-account",
    sessionBindingHash: "a".repeat(64), provider: "steam", providerSubject: "fault-subject",
  }), error => error === operationError);
  assert.equal(releaseCalls, 1);
  assert.equal(releasedWith, undefined);
});

test("account identity early-return rollback is retried before reusing the client", async () => {
  const rollbackError = new Error("first rollback attempt failed");
  let rollbackCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN" || sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT challenge_id FROM account_identity_link_challenges") ||
          sql.startsWith("SELECT challenge_id FROM account_identity_unlink_challenges")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql === "ROLLBACK") {
        rollbackCalls += 1;
        if (rollbackCalls === 1) throw rollbackError;
        return { rows: [], rowCount: 0 };
      }
      throw new Error("Unexpected SQL in early-return rollback test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresAccountIdentityLinkStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.completeLink({
    challengeId: randomUUID(), tokenHash: Buffer.alloc(32), accountId: "early-return-account",
    sessionBindingHash: "a".repeat(64), provider: "steam", providerSubject: "early-return-subject",
  }), error => error === rollbackError);
  assert.equal(rollbackCalls, 2);
  assert.equal(releasedWith, undefined);
});

test("account identity unlink early-return rollback failure destroys an uncertain client", async () => {
  const rollbackError = new Error("rollback connection failure");
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN" || sql.includes("pg_advisory_xact_lock")) return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT challenge_id FROM account_identity_unlink_challenges")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL in unlink rollback test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresAccountIdentityLinkStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.completeUnlink({
    challengeId: randomUUID(), tokenHash: Buffer.alloc(32), accountId: "unlink-account",
    sessionBindingHash: "a".repeat(64), provider: "steam", providerSubject: "unlink-subject",
    usableLoginProviders: ["steam", "apple"],
  }), error => error === rollbackError);
  assert.equal(releasedWith, rollbackError);
});

test("account identity store attempts rollback when BEGIN outcome is uncertain", async () => {
  const beginError = new Error("simulated lost BEGIN response");
  let rollbackCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") throw beginError;
      if (sql === "ROLLBACK") { rollbackCalls += 1; return { rows: [], rowCount: 0 }; }
      throw new Error("Unexpected SQL in identity BEGIN test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresAccountIdentityLinkStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.completeLink({
    challengeId: randomUUID(), tokenHash: Buffer.alloc(32), accountId: "begin-identity-account",
    sessionBindingHash: "a".repeat(64), provider: "steam", providerSubject: "begin-subject",
  }), error => error === beginError);
  assert.equal(rollbackCalls, 1);
  assert.equal(releasedWith, undefined);
});


// A Steam-owned inventory projection must keep the verified Steam identity linked.
test("Steam unlink is blocked and its challenge consumed while Steam-owned inventory exists", async () => {
  const statements: string[] = [];
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql === "BEGIN" || sql === "COMMIT" || sql.includes("pg_advisory_xact_lock")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith("SELECT challenge_id FROM account_identity_unlink_challenges")) {
        return { rows: [{ challenge_id: "challenge-1" }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT provider_subject FROM account_platform_identities")) {
        return { rows: [{ provider_subject: "76561198000000001" }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT count(*)::int AS identity_count")) {
        return { rows: [{ identity_count: 2 }], rowCount: 1 };
      }
      if (sql === "SAVEPOINT steam_identity_unlink") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith("DELETE FROM account_platform_identities")) {
        const error = new Error("Steam identity cannot be deleted while Steam-owned inventory exists.");
        Object.assign(error, { code: "PZ001" });
        throw error;
      }
      if (sql === "ROLLBACK TO SAVEPOINT steam_identity_unlink" ||
          sql === "RELEASE SAVEPOINT steam_identity_unlink") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith("UPDATE account_identity_unlink_challenges")) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error("Unexpected SQL in Steam inventory unlink test: " + sql);
    },
    release: () => {},
  };
  const store = new PostgresAccountIdentityLinkStore({
    connect: async () => client,
  } as unknown as Pool);

  const result = await store.completeUnlink({
    challengeId: randomUUID(),
    tokenHash: Buffer.alloc(32),
    accountId: "psz-account-1",
    sessionBindingHash: "a".repeat(64),
    provider: "steam",
    providerSubject: "76561198000000001",
    usableLoginProviders: ["steam", "apple"],
  });

  assert.deepEqual(result, { status: "steam_inventory_present" });
  assert.equal(statements.some(sql => sql.startsWith("DELETE FROM account_platform_identities")), true);
  assert.equal(statements.includes("ROLLBACK TO SAVEPOINT steam_identity_unlink"), true);
  assert.equal(statements.includes("RELEASE SAVEPOINT steam_identity_unlink"), true);
  assert.equal(statements.some(sql => sql.startsWith("INSERT INTO account_identity_audit_events")), false);
  assert.equal(statements.some(sql => sql.startsWith("UPDATE account_identity_unlink_challenges")), true);
  assert.equal(statements[statements.length - 1], "COMMIT");
});
