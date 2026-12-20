import type { Pool } from "pg";
import type { SteamAccountStore } from "./steam-auth-service.js";

const ACCOUNT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const STEAM_ID_PATTERN = /^\d{17}$/;

/** Creates a canonical PSZ account and its verified Steam identity atomically. */
export class PostgresSteamAccountStore implements SteamAccountStore {
  constructor(private readonly pool: Pool) {}

  async findOrCreateSteamAccount(input: {
    proposedAccountId: string;
    steamId: string;
  }): Promise<{ accountId: string; created: boolean }> {
    if (!ACCOUNT_PATTERN.test(input.proposedAccountId) || !STEAM_ID_PATTERN.test(input.steamId)) {
      throw new TypeError("Invalid proposed account ID or verified SteamID.");
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "INSERT INTO accounts (account_id) VALUES ($1) ON CONFLICT (account_id) DO NOTHING",
        [input.proposedAccountId],
      );
      const inserted = await client.query<{ account_id: string }>(
        "INSERT INTO account_platform_identities (provider, provider_subject, account_id) " +
        "VALUES ('steam', $1, $2) ON CONFLICT (provider, provider_subject) DO NOTHING " +
        "RETURNING account_id",
        [input.steamId, input.proposedAccountId],
      );

      if (inserted.rowCount === 1) {
        await client.query("COMMIT");
        return { accountId: input.proposedAccountId, created: true };
      }

      await client.query("ROLLBACK");
      const existing = await this.pool.query<{ account_id: string }>(
        "SELECT account_id FROM account_platform_identities " +
        "WHERE provider = 'steam' AND provider_subject = $1",
        [input.steamId],
      );
      if (!existing.rows[0] || !ACCOUNT_PATTERN.test(existing.rows[0].account_id)) {
        throw new Error("Steam account identity could not be resolved after a concurrent insert.");
      }
      return { accountId: existing.rows[0].account_id, created: false };
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
      if (isUniqueViolation(error)) {
        const existing = await this.pool.query<{ account_id: string }>(
          "SELECT account_id FROM account_platform_identities " +
          "WHERE provider = 'steam' AND provider_subject = $1",
          [input.steamId],
        );
        if (existing.rows[0] && ACCOUNT_PATTERN.test(existing.rows[0].account_id)) {
          return { accountId: existing.rows[0].account_id, created: false };
        }
      }
      throw error;
    } finally {
      client.release();
    }
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && (error as { code?: unknown }).code === "23505";
}
