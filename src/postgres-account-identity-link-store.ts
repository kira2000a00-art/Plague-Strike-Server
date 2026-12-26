import type { Pool } from "pg";
import type {
  AccountIdentityLinkStore,
  AccountLinkChallenge,
  CompleteAccountLinkResult,
  AccountLinkProvider,
} from "./account-identity-linking.js";

export interface LinkedPlatformIdentity {
  provider: AccountLinkProvider;
  providerSubject: string;
}

/** PostgreSQL account-identity store; reads are scoped to a canonical PSZ account. */
export class PostgresAccountIdentityLinkStore implements AccountIdentityLinkStore {
  constructor(private readonly pool: Pool) {}

  /** List linked providers without exposing external provider subject identifiers. */
  async listLinkedIdentities(accountId: string): Promise<Array<{ provider: AccountLinkProvider; linkedAt: string }>> {
    if (typeof accountId !== "string" || !/^[A-Za-z0-9._:-]{1,256}$/.test(accountId)) {
      throw new TypeError("Invalid account identity lookup.");
    }
    const result = await this.pool.query<{ provider: AccountLinkProvider; linked_at: Date | string }>(
      "SELECT provider, linked_at FROM account_platform_identities " +
      "WHERE account_id = $1 ORDER BY linked_at ASC, provider ASC",
      [accountId],
    );
    return result.rows.map(row => ({
      provider: row.provider,
      linkedAt: new Date(row.linked_at).toISOString(),
    }));
  }

  /** Resolve a previously linked provider subject from the authenticated PSZ account. */
  async findLinkedIdentity(
    accountId: string,
    provider: AccountLinkProvider,
  ): Promise<LinkedPlatformIdentity | null> {
    if (typeof accountId !== "string" || !/^[A-Za-z0-9._:-]{1,256}$/.test(accountId) ||
        (provider !== "steam" && provider !== "eos" && provider !== "apple" && provider !== "google")) {
      throw new TypeError("Invalid account identity lookup.");
    }
    const result = await this.pool.query<{ provider_subject: string }>(
      "SELECT provider_subject FROM account_platform_identities " +
      "WHERE account_id = $1 AND provider = $2 LIMIT 1",
      [accountId, provider],
    );
    const row = result.rows[0];
    return row ? { provider, providerSubject: row.provider_subject } : null;
  }

  async createChallenge(challenge: AccountLinkChallenge): Promise<void> {
    await this.pool.query(
      "INSERT INTO account_identity_link_challenges " +
      "(challenge_id, token_hash, account_id, session_binding_hash, provider, expires_at) " +
      "VALUES ($1, $2, $3, $4, $5, $6)",
      [challenge.challengeId, challenge.tokenHash, challenge.accountId,
        challenge.sessionBindingHash, challenge.provider, challenge.expiresAt],
    );
  }

  async createUnlinkChallenge(challenge: AccountLinkChallenge): Promise<void> {
    await this.pool.query(
      "INSERT INTO account_identity_unlink_challenges " +
      "(challenge_id, token_hash, account_id, session_binding_hash, provider, expires_at) " +
      "VALUES ($1, $2, $3, $4, $5, $6)",
      [challenge.challengeId, challenge.tokenHash, challenge.accountId,
        challenge.sessionBindingHash, challenge.provider, challenge.expiresAt],
    );
  }

  async cleanupExpiredUnlinkChallenges(retentionSeconds = 86_400): Promise<number> {
    if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds < 60 ||
        retentionSeconds > 31_536_000) {
      throw new TypeError("Challenge retention must be from 60 seconds to one year.");
    }
    const result = await this.pool.query(
      "DELETE FROM account_identity_unlink_challenges " +
      "WHERE expires_at < clock_timestamp() - make_interval(secs => $1::integer)",
      [retentionSeconds],
    );
    return result.rowCount ?? 0;
  }

  /** Remove challenges only after their expiry plus the configured audit/retry retention. */
  async cleanupExpiredChallenges(retentionSeconds = 86_400): Promise<number> {
    if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds < 60 ||
        retentionSeconds > 31_536_000) {
      throw new TypeError("Challenge retention must be from 60 seconds to one year.");
    }
    const result = await this.pool.query(
      "DELETE FROM account_identity_link_challenges " +
      "WHERE expires_at < clock_timestamp() - make_interval(secs => $1::integer)",
      [retentionSeconds],
    );
    return result.rowCount ?? 0;
  }

  async completeUnlink(input: {
    challengeId: string;
    tokenHash: Buffer;
    accountId: string;
    sessionBindingHash: string;
    provider: AccountLinkProvider;
    providerSubject: string;
    usableLoginProviders: Array<"steam" | "apple" | "google">;
  }): Promise<{ status: "unlinked" | "challenge_invalid" | "identity_missing" | "last_identity" | "steam_inventory_present" }> {
    if (!Array.isArray(input.usableLoginProviders) ||
        input.usableLoginProviders.length === 0 ||
        new Set(input.usableLoginProviders).size !== input.usableLoginProviders.length ||
        input.usableLoginProviders.some(provider =>
          provider !== "steam" && provider !== "apple" && provider !== "google") ||
        !input.usableLoginProviders.includes(input.provider as "steam" | "apple" | "google")) {
      throw new TypeError("At least one configured login provider, including the verified provider, is required.");
    }
    const client = await this.pool.connect();
    let transactionOpen = false;
    let releaseError: Error | undefined;
    try {
      transactionOpen = true;
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [input.accountId]);

      const challenge = await client.query<{ challenge_id: string }>(
        "SELECT challenge_id FROM account_identity_unlink_challenges " +
        "WHERE challenge_id = $1 AND token_hash = $2 AND account_id = $3 " +
        "AND session_binding_hash = $4 AND provider = $5 AND consumed_at IS NULL " +
        "AND expires_at > clock_timestamp() FOR UPDATE",
        [input.challengeId, input.tokenHash, input.accountId, input.sessionBindingHash, input.provider],
      );
      if (challenge.rowCount !== 1) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "challenge_invalid" };
      }

      const identity = await client.query<{ provider_subject: string }>(
        "SELECT provider_subject FROM account_platform_identities " +
        "WHERE account_id = $1 AND provider = $2",
        [input.accountId, input.provider],
      );
      const row = identity.rows[0];
      if (!row || row.provider_subject !== input.providerSubject) {
        await client.query(
          "UPDATE account_identity_unlink_challenges SET consumed_at = clock_timestamp() WHERE challenge_id = $1",
          [input.challengeId],
        );
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "identity_missing" };
      }

      const count = await client.query<{ identity_count: number }>(
        "SELECT count(*)::int AS identity_count FROM account_platform_identities " +
        "WHERE account_id = $1 AND provider = ANY($2::text[])",
        [input.accountId, input.usableLoginProviders],
      );
      if ((count.rows[0]?.identity_count ?? 0) <= 1) {
        await client.query(
          "UPDATE account_identity_unlink_challenges SET consumed_at = clock_timestamp() WHERE challenge_id = $1",
          [input.challengeId],
        );
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "last_identity" };
      }

      // The database DELETE trigger performs the Steam-inventory check while
      // holding the identity row lock, then locks the canonical account row.
      // Use a savepoint so the trigger's dedicated PZ001 conflict can consume the challenge
      // without aborting the surrounding unlink transaction.
      if (input.provider === "steam") await client.query("SAVEPOINT steam_identity_unlink");
      let removedRowCount = 0;
      try {
        const removed = await client.query(
          "DELETE FROM account_platform_identities " +
          "WHERE account_id = $1 AND provider = $2 AND provider_subject = $3",
          [input.accountId, input.provider, input.providerSubject],
        );
        removedRowCount = removed.rowCount ?? 0;
      } catch (error) {
        const sqlState = typeof error === "object" && error !== null && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
        if (input.provider !== "steam" || sqlState !== "PZ001") throw error;
        await client.query("ROLLBACK TO SAVEPOINT steam_identity_unlink");
        await client.query("RELEASE SAVEPOINT steam_identity_unlink");
        await client.query(
          "UPDATE account_identity_unlink_challenges SET consumed_at = clock_timestamp() WHERE challenge_id = $1",
          [input.challengeId],
        );
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "steam_inventory_present" };
      }
      if (input.provider === "steam") await client.query("RELEASE SAVEPOINT steam_identity_unlink");
      if (removedRowCount !== 1) throw new Error("Identity changed during unlink transaction.");

      await client.query(
        "UPDATE account_identity_unlink_challenges SET consumed_at = clock_timestamp() WHERE challenge_id = $1",
        [input.challengeId],
      );
      await client.query(
        "INSERT INTO account_identity_audit_events " +
        "(account_id, provider, provider_subject, action, challenge_id) " +
        "VALUES ($1, $2, $3, 'unlinked', $4)",
        [input.accountId, input.provider, input.providerSubject, input.challengeId],
      );
      await client.query("COMMIT");
      transactionOpen = false;
      return { status: "unlinked" };
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK").catch(rollbackError => {
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error("PostgreSQL transaction rollback failed.");
        });
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }

  async completeLink(input: {
    challengeId: string;
    tokenHash: Buffer;
    accountId: string;
    sessionBindingHash: string;
    provider: AccountLinkProvider;
    providerSubject: string;
  }): Promise<CompleteAccountLinkResult> {
    const client = await this.pool.connect();
    let transactionOpen = false;
    let releaseError: Error | undefined;

    try {
      transactionOpen = true;
      await client.query("BEGIN");
      // Serialize all identity mutations for this PSZ account, including concurrent
      // link/unlink attempts created with different challenges.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [input.accountId]);

      const challenge = await client.query<{ challenge_id: string }>(
        "SELECT challenge_id FROM account_identity_link_challenges " +
        "WHERE challenge_id = $1 AND token_hash = $2 AND account_id = $3 " +
        "AND session_binding_hash = $4 AND provider = $5 AND consumed_at IS NULL " +
        "AND expires_at > clock_timestamp() FOR UPDATE",
        [input.challengeId, input.tokenHash, input.accountId, input.sessionBindingHash, input.provider],
      );

      if (challenge.rowCount !== 1) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "challenge_invalid" };
      }

      // Keep the challenge transaction alive if the identity INSERT hits a
      // uniqueness constraint. A terminal conflict must still consume the
      // one-time challenge, without leaving a partially inserted identity.
      await client.query("SAVEPOINT account_identity_link_insert");
      try {
        await client.query(
          "INSERT INTO account_platform_identities (provider, provider_subject, account_id) " +
          "VALUES ($1, $2, $3)",
          [input.provider, input.providerSubject, input.accountId],
        );
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        await client.query("ROLLBACK TO SAVEPOINT account_identity_link_insert");
        await client.query("RELEASE SAVEPOINT account_identity_link_insert");
        const consumed = await client.query(
          "UPDATE account_identity_link_challenges SET consumed_at = clock_timestamp() " +
          "WHERE challenge_id = $1 AND consumed_at IS NULL",
          [input.challengeId],
        );
        if (consumed.rowCount !== 1) {
          throw new Error("Identity-link challenge could not be consumed after conflict.");
        }
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "identity_conflict" };
      }
      await client.query("RELEASE SAVEPOINT account_identity_link_insert");

      await client.query(
        "UPDATE account_identity_link_challenges SET consumed_at = clock_timestamp() " +
        "WHERE challenge_id = $1",
        [input.challengeId],
      );
      await client.query(
        "INSERT INTO account_identity_audit_events " +
        "(account_id, provider, provider_subject, action, challenge_id) " +
        "VALUES ($1, $2, $3, 'linked', $4)",
        [input.accountId, input.provider, input.providerSubject, input.challengeId],
      );

      await client.query("COMMIT");
      transactionOpen = false;
      return { status: "linked" };
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK").catch(rollbackError => {
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error("PostgreSQL transaction rollback failed.");
        });
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && (error as { code?: unknown }).code === "23505";
}
