import type { Pool } from "pg";
import type { ServiceRequestNonceStore } from "./service-request-auth.js";

/** Shared PostgreSQL nonce registry; safe across backend processes and regions. */
export class PostgresServiceRequestNonceStore implements ServiceRequestNonceStore {
  constructor(private readonly pool: Pool) {}

  async claim(principalId: string, nonce: string, expiresAtSeconds: number): Promise<boolean> {
    const result = await this.pool.query<{ nonce: string }>(
      "INSERT INTO service_request_nonces (principal_id, nonce, expires_at) " +
      "VALUES ($1, $2, to_timestamp($3)) " +
      "ON CONFLICT (principal_id, nonce) DO UPDATE " +
      "SET expires_at = EXCLUDED.expires_at " +
      "WHERE service_request_nonces.expires_at <= clock_timestamp() " +
      "RETURNING nonce",
      [principalId, nonce, expiresAtSeconds],
    );
    return result.rowCount === 1;
  }
}
