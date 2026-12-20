import type { Pool } from "pg";
import type { MobileIdentityProvider } from "./oidc-id-token-verifier.js";

const ACCOUNT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const SUBJECT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

/** Creates or resolves one canonical PSZ account for a verified Apple/Google subject. */
export class PostgresOidcAccountStore {
  constructor(private readonly pool: Pool) {}

  async findOrCreate(input: {
    proposedAccountId: string;
    provider: MobileIdentityProvider;
    providerSubject: string;
  }): Promise<{ accountId: string; created: boolean }> {
    if (!ACCOUNT_PATTERN.test(input.proposedAccountId) ||
        (input.provider !== "apple" && input.provider !== "google") ||
        !SUBJECT_PATTERN.test(input.providerSubject)) {
      throw new TypeError("Invalid verified mobile identity.");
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
        "VALUES ($1, $2, $3) ON CONFLICT (provider, provider_subject) DO NOTHING RETURNING account_id",
        [input.provider, input.providerSubject, input.proposedAccountId],
      );
      if (inserted.rowCount === 1) {
        await client.query("COMMIT");
        return { accountId: input.proposedAccountId, created: true };
      }
      await client.query("ROLLBACK");
      const existing = await this.pool.query<{ account_id: string }>(
        "SELECT account_id FROM account_platform_identities WHERE provider = $1 AND provider_subject = $2",
        [input.provider, input.providerSubject],
      );
      if (!existing.rows[0] || !ACCOUNT_PATTERN.test(existing.rows[0].account_id)) {
        throw new Error("Verified mobile identity could not be resolved after a concurrent insert.");
      }
      return { accountId: existing.rows[0].account_id, created: false };
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* preserve original error */ }
      if (typeof error === "object" && error !== null && "code" in error &&
          (error as { code?: unknown }).code === "23505") {
        const existing = await this.pool.query<{ account_id: string }>(
          "SELECT account_id FROM account_platform_identities WHERE provider = $1 AND provider_subject = $2",
          [input.provider, input.providerSubject],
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
