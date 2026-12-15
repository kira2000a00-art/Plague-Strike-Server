import type { Pool } from "pg";
import type {
  PlayerAccountIdentityStore,
  SupportedPlatformProvider,
} from "./trusted-reservation-command.js";

const SUBJECT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const ACCOUNT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

/** Read-only resolver; identity linking is a separate authenticated workflow. */
export class PostgresPlayerAccountIdentityStore implements PlayerAccountIdentityStore {
  constructor(private readonly pool: Pool) {}

  async findAccount(
    provider: SupportedPlatformProvider,
    providerSubject: string,
  ): Promise<string | null> {
    if ((provider !== "steam" && provider !== "eos") || !SUBJECT_PATTERN.test(providerSubject)) {
      throw new TypeError("Invalid verified platform identity.");
    }
    const result = await this.pool.query<{ account_id: string }>(
      "SELECT account_id FROM account_platform_identities " +
      "WHERE provider = $1 AND provider_subject = $2 LIMIT 1",
      [provider, providerSubject],
    );
    const accountId = result.rows[0]?.account_id;
    return typeof accountId === "string" && ACCOUNT_PATTERN.test(accountId) ? accountId : null;
  }

  /** Returns an already-linked identity for a canonical PSZ account; never creates or links one. */
  async findIdentityForAccount(
    accountId: string,
    provider: SupportedPlatformProvider,
  ): Promise<{ provider: SupportedPlatformProvider; providerSubject: string } | null> {
    if (!ACCOUNT_PATTERN.test(accountId) || (provider !== "steam" && provider !== "eos")) {
      throw new TypeError("Invalid canonical account identity lookup.");
    }
    const result = await this.pool.query<{ provider_subject: string }>(
      "SELECT provider_subject FROM account_platform_identities " +
      "WHERE account_id = $1 AND provider = $2 LIMIT 1",
      [accountId, provider],
    );
    const providerSubject = result.rows[0]?.provider_subject;
    if (typeof providerSubject !== "string" || !SUBJECT_PATTERN.test(providerSubject)) return null;
    return { provider, providerSubject };
  }
}
