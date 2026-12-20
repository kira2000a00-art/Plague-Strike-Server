import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { AccountLinkRateLimit } from "./account-identity-link-http-handler.js";

const ACCOUNT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;

export interface PostgresAccountLinkRateLimiterConfig {
  /** Resolve a stable client key using trusted proxy/runtime metadata only. */
  getTrustedClientKey(request: Request): string;
  windowSeconds?: number;
  maxStartsPerAccount?: number;
  maxFinishesPerAccount?: number;
  maxStartsPerClient?: number;
  maxFinishesPerClient?: number;
  clientKeyHashPepper?: string;
}

/**
 * Shared PostgreSQL fixed-window limiter for account-link HTTP requests.
 * It atomically increments separate account and trusted-client buckets.
 */
export class PostgresAccountLinkRateLimiter implements AccountLinkRateLimit {
  private readonly windowSeconds: number;
  private readonly limits: Record<"start" | "finish", { account: number; client: number }>;

  constructor(
    private readonly pool: Pool,
    private readonly config: PostgresAccountLinkRateLimiterConfig,
  ) {
    this.windowSeconds = config.windowSeconds ?? 60;
    this.limits = {
      start: {
        account: config.maxStartsPerAccount ?? 3,
        client: config.maxStartsPerClient ?? 30,
      },
      finish: {
        account: config.maxFinishesPerAccount ?? 5,
        client: config.maxFinishesPerClient ?? 60,
      },
    };

    if (!Number.isSafeInteger(this.windowSeconds) || this.windowSeconds < 10 || this.windowSeconds > 3600) {
      throw new TypeError("Rate-limit window must be from 10 to 3600 seconds.");
    }
    for (const [action, limits] of Object.entries(this.limits)) {
      if (!Number.isSafeInteger(limits.account) || limits.account < 1 || limits.account > 1000 ||
          !Number.isSafeInteger(limits.client) || limits.client < 1 || limits.client > 10000) {
        throw new TypeError(`Invalid ${action} rate-limit thresholds.`);
      }
    }
    if (config.clientKeyHashPepper !== undefined &&
        (config.clientKeyHashPepper.length < 32 || config.clientKeyHashPepper.length > 512)) {
      throw new TypeError("Client-key hash pepper must contain from 32 to 512 characters.");
    }
  }

  async consume(input: {
    accountId: string;
    action: "start" | "finish";
    request: Request;
  }): Promise<boolean> {
    if (!ACCOUNT_PATTERN.test(input.accountId) ||
        (input.action !== "start" && input.action !== "finish")) {
      throw new TypeError("Invalid account-link rate-limit input.");
    }

    const clientKey = this.config.getTrustedClientKey(input.request);
    if (typeof clientKey !== "string" || clientKey.length < 1 || clientKey.length > 512) {
      throw new TypeError("Trusted client key is missing or invalid.");
    }

    const hash = (value: string) => createHash("sha256")
      .update(this.config.clientKeyHashPepper ?? "")
      .update("\0")
      .update(value, "utf8")
      .digest("hex");
    const accountHash = hash(input.accountId);
    const clientHash = hash(clientKey);
    const threshold = this.limits[input.action];

    const result = await this.pool.query<{ allowed: boolean }>(
      "WITH limits(scope_type, scope_hash, max_requests) AS ( " +
      "  VALUES ('account', $1::char(64), $4::integer), ('client', $2::char(64), $5::integer) " +
      "), bucket AS ( " +
      "  SELECT date_bin(make_interval(secs => $6::integer), clock_timestamp(), " +
      "    TIMESTAMPTZ '1970-01-01 00:00:00+00') AS window_started_at " +
      "), upserted AS ( " +
      "  INSERT INTO account_link_rate_limit_buckets " +
      "    (scope_type, scope_hash, action, window_started_at, request_count) " +
      "  SELECT limits.scope_type, limits.scope_hash, $3, bucket.window_started_at, 1 " +
      "  FROM limits CROSS JOIN bucket " +
      "  ON CONFLICT (scope_type, scope_hash, action, window_started_at) " +
      "  DO UPDATE SET request_count = account_link_rate_limit_buckets.request_count + 1 " +
      "  RETURNING scope_type, request_count " +
      ") " +
      "SELECT bool_and(upserted.request_count <= limits.max_requests) AS allowed " +
      "FROM upserted JOIN limits USING (scope_type)",
      [accountHash, clientHash, input.action, threshold.account, threshold.client, this.windowSeconds],
    );

    return result.rows[0]?.allowed === true;
  }

  /** Remove expired buckets; invoke periodically from a trusted maintenance worker. */
  async cleanupExpiredBuckets(retentionSeconds = 86_400): Promise<number> {
    if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds < this.windowSeconds ||
        retentionSeconds > 31_536_000) {
      throw new TypeError("Rate-limit retention must be at least one window and at most one year.");
    }
    const result = await this.pool.query(
      "DELETE FROM account_link_rate_limit_buckets " +
      "WHERE window_started_at < clock_timestamp() - make_interval(secs => $1::integer)",
      [retentionSeconds],
    );
    return result.rowCount ?? 0;
  }
}
