import type { Pool } from "pg";
import type {
  PlayerAccountIdentityStore,
  SupportedPlatformProvider,
} from "./trusted-reservation-command.js";

/** Read-only resolver; identity linking is a separate authenticated workflow. */
export class PostgresPlayerAccountIdentityStore implements PlayerAccountIdentityStore {
  constructor(private readonly pool: Pool) {}

  async findAccount(
    provider: SupportedPlatformProvider,
    providerSubject: string,
  ): Promise<string | null> {
    const result = await this.pool.query<{ account_id: string }>(
      "SELECT account_id FROM account_platform_identities " +
      "WHERE provider = $1 AND provider_subject = $2 LIMIT 1",
      [provider, providerSubject],
    );
    return result.rows[0]?.account_id ?? null;
  }
}
