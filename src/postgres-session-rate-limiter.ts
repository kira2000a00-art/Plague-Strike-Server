import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { SessionRateLimit } from "./session-http-handler.js";

export interface PostgresSessionRateLimiterConfig {
  /** Resolve only from trusted runtime metadata or a correctly configured proxy chain. */
  getTrustedClientKey(request: Request): string;
  windowSeconds?: number;
  maxExtendPerAccount?: number;
  maxRotatePerAccount?: number;
  maxRevokePerAccount?: number;
  maxExtendPerClient?: number;
  maxRotatePerClient?: number;
  maxRevokePerClient?: number;
  maxAdmissionPerAccount?: number;
  maxAdmissionPerClient?: number;
  maxMatchmakingPerAccount?: number;
  maxMatchmakingPerClient?: number;
  clientKeyHashPepper: string;
}

/** Shared PostgreSQL fixed-window limiter for authenticated session lifecycle operations. */
export class PostgresSessionRateLimiter implements SessionRateLimit {
  private readonly windowSeconds: number;
  private readonly limits: Record<"extend" | "rotate" | "revoke" | "admission" | "matchmaking", { account: number; client: number }>;

  constructor(private readonly pool: Pool, private readonly config: PostgresSessionRateLimiterConfig) {
    this.windowSeconds = config.windowSeconds ?? 60;
    this.limits = {
      extend: { account: config.maxExtendPerAccount ?? 30, client: config.maxExtendPerClient ?? 120 },
      rotate: { account: config.maxRotatePerAccount ?? 10, client: config.maxRotatePerClient ?? 60 },
      revoke: { account: config.maxRevokePerAccount ?? 10, client: config.maxRevokePerClient ?? 60 },
      admission: { account: config.maxAdmissionPerAccount ?? 20, client: config.maxAdmissionPerClient ?? 120 },
      matchmaking: { account: config.maxMatchmakingPerAccount ?? 10, client: config.maxMatchmakingPerClient ?? 60 },
    };
    if (!Number.isSafeInteger(this.windowSeconds) || this.windowSeconds < 10 || this.windowSeconds > 3600) {
      throw new TypeError("Session rate-limit window must be from 10 to 3600 seconds.");
    }
    for (const [action, limits] of Object.entries(this.limits)) {
      if (!Number.isSafeInteger(limits.account) || limits.account < 1 || limits.account > 10000 ||
          !Number.isSafeInteger(limits.client) || limits.client < 1 || limits.client > 50000) {
        throw new TypeError(`Invalid ${action} session rate-limit thresholds.`);
      }
    }
    if (typeof config.clientKeyHashPepper !== "string" ||
        config.clientKeyHashPepper.length < 32 || config.clientKeyHashPepper.length > 512) {
      throw new TypeError("Session rate-limit pepper must contain from 32 to 512 characters.");
    }
  }

  async consume(input: {
    accountId: string;
    action: "extend" | "rotate" | "revoke" | "admission" | "matchmaking";
    request: Request;
  }): Promise<boolean> {
    if (!/^[A-Za-z0-9._:-]{1,256}$/.test(input.accountId) || !(input.action in this.limits)) {
      throw new TypeError("Invalid session rate-limit input.");
    }
    const clientKey = this.config.getTrustedClientKey(input.request);
    if (typeof clientKey !== "string" || clientKey.length < 1 || clientKey.length > 512) {
      throw new TypeError("Trusted client key is missing or invalid.");
    }
    const digest = (value: string) => createHash("sha256")
      .update(this.config.clientKeyHashPepper, "utf8").update("\0").update(value, "utf8").digest("hex");
    const accountHash = digest(input.accountId);
    const clientHash = digest(clientKey);
    const limits = this.limits[input.action];
    const result = await this.pool.query<{ allowed: boolean }>(
      "WITH limits(scope_type, scope_hash, max_requests) AS (" +
      " VALUES ('account', $1::char(64), $4::integer), ('client', $2::char(64), $5::integer)" +
      "), bucket AS (" +
      " SELECT date_bin(make_interval(secs => $6::integer), clock_timestamp()," +
      " TIMESTAMPTZ '1970-01-01 00:00:00+00') AS window_started_at" +
      "), upserted AS (" +
      " INSERT INTO session_rate_limit_buckets (scope_type, scope_hash, action, window_started_at, request_count)" +
      " SELECT limits.scope_type, limits.scope_hash, $3, bucket.window_started_at, 1" +
      " FROM limits CROSS JOIN bucket" +
      " ON CONFLICT (scope_type, scope_hash, action, window_started_at)" +
      " DO UPDATE SET request_count = session_rate_limit_buckets.request_count + 1" +
      " RETURNING scope_type, request_count" +
      ") SELECT bool_and(upserted.request_count <= limits.max_requests) AS allowed" +
      " FROM upserted JOIN limits USING (scope_type)",
      [accountHash, clientHash, input.action, limits.account, limits.client, this.windowSeconds],
    );
    return result.rows[0]?.allowed === true;
  }

  async cleanupExpiredBuckets(retentionSeconds = 86_400): Promise<number> {
    if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds < this.windowSeconds ||
        retentionSeconds > 31_536_000) throw new TypeError("Invalid session rate-limit retention.");
    const result = await this.pool.query(
      "DELETE FROM session_rate_limit_buckets WHERE window_started_at < " +
      "clock_timestamp() - make_interval(secs => $1::integer)", [retentionSeconds],
    );
    return result.rowCount ?? 0;
  }
}
