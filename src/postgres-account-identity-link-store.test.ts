import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresAccountIdentityLinkStore } from "./postgres-account-identity-link-store.js";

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
      ]) {
        const migration = await readFile(
          new URL("../migrations/" + migrationName, import.meta.url),
          "utf8",
        );
        await pool.query(migration);
      }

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
