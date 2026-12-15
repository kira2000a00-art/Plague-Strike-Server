import type { Pool } from "pg";
import type { PlayerAccountIdentityStore, SupportedPlatformProvider } from "./trusted-reservation-command.js";

const ACCOUNT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const SUBJECT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

/** Resolves only an already-linked canonical PSZ account; it never creates or links identities. */
export class PostgresPlatformIdentityStore implements PlayerAccountIdentityStore {
  constructor(private readonly pool: Pool) {}

  async findAccount(provider: SupportedPlatformProvider, providerSubject: string): Promise<string | null> {
    if ((provider !== "steam" && provider !== "eos") || !SUBJECT_PATTERN.test(providerSubject)) {
      throw new TypeError("Invalid verified platform identity.");
    }
    const result = await this.pool.query<{ account_id: string }>(
      "SELECT account_id FROM account_platform_identities WHERE provider = $1 AND provider_subject = $2",
      [provider, providerSubject],
    );
    const accountId = result.rows[0]?.account_id;
    return typeof accountId === "string" && ACCOUNT_PATTERN.test(accountId) ? accountId : null;
  }
}
