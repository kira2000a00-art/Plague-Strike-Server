import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { SteamLoginRateLimit } from "./steam-auth-http-handler.js";

export interface PostgresSteamAuthRateLimiterConfig {
  /** Resolve only from trusted runtime metadata or a correctly configured proxy chain. */
  getTrustedClientKey(request: Request): string;
  windowSeconds?: number;
  maxRequestsPerClient?: number;
  clientKeyHashPepper: string;
}

/** Shared PostgreSQL fixed-window limiter for the unauthenticated Steam login endpoint. */
export class PostgresSteamAuthRateLimiter implements SteamLoginRateLimit {
  private readonly windowSeconds: number;
  private readonly maxRequests: number;

  constructor(private readonly pool: Pool, private readonly config: PostgresSteamAuthRateLimiterConfig) {
    this.windowSeconds = config.windowSeconds ?? 60;
    this.maxRequests = config.maxRequestsPerClient ?? 20;
    if (!Number.isSafeInteger(this.windowSeconds) || this.windowSeconds < 10 || this.windowSeconds > 3600) {
      throw new TypeError("Steam auth rate-limit window must be from 10 to 3600 seconds.");
    }
    if (!Number.isSafeInteger(this.maxRequests) || this.maxRequests < 1 || this.maxRequests > 1000) {
      throw new TypeError("Steam auth request limit must be from 1 to 1000.");
    }
    if (typeof config.clientKeyHashPepper !== "string" ||
        config.clientKeyHashPepper.length < 32 || config.clientKeyHashPepper.length > 512) {
      throw new TypeError("Steam auth client-key pepper must contain from 32 to 512 characters.");
    }
  }

  async consume(request: Request): Promise<boolean> {
    const clientKey = this.config.getTrustedClientKey(request);
    if (typeof clientKey !== "string" || clientKey.length < 1 || clientKey.length > 512) {
      throw new TypeError("Trusted Steam auth client key is missing or invalid.");
    }
    const clientHash = createHash("sha256")
      .update(this.config.clientKeyHashPepper, "utf8")
      .update("\0")
      .update(clientKey, "utf8")
      .digest("hex");

    const result = await this.pool.query<{ allowed: boolean }>(
      "WITH bucket AS ( " +
      "  SELECT date_bin(make_interval(secs => $2::integer), clock_timestamp(), " +
      "    TIMESTAMPTZ '1970-01-01 00:00:00+00') AS window_started_at " +
      "), upserted AS ( " +
      "  INSERT INTO steam_auth_rate_limit_buckets (client_hash, window_started_at, request_count) " +
      "  SELECT $1::char(64), bucket.window_started_at, 1 FROM bucket " +
      "  ON CONFLICT (client_hash, window_started_at) " +
      "  DO UPDATE SET request_count = steam_auth_rate_limit_buckets.request_count + 1 " +
      "  RETURNING request_count " +
      ") SELECT request_count <= $3::integer AS allowed FROM upserted",
      [clientHash, this.windowSeconds, this.maxRequests],
    );
    return result.rows[0]?.allowed === true;
  }

  async cleanupExpiredBuckets(retentionSeconds = 86_400): Promise<number> {
    if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds < this.windowSeconds ||
        retentionSeconds > 31_536_000) {
      throw new TypeError("Steam auth rate-limit retention must be at least one window and at most one year.");
    }
    const result = await this.pool.query(
      "DELETE FROM steam_auth_rate_limit_buckets " +
      "WHERE window_started_at < clock_timestamp() - make_interval(secs => $1::integer)",
      [retentionSeconds],
    );
    return result.rowCount ?? 0;
  }
}
