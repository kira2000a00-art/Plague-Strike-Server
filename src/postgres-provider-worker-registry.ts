import type { Pool } from "pg";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ERROR_CODE = /^[a-z0-9_]{1,64}$/;
export interface ProviderWorkerSummary {
  activeWorkers: number; staleWorkers: number; stoppedWorkers: number;
  oldestHeartbeatAgeSeconds: number | null; heartbeatMaxAgeSeconds: number;
}
/** Retained process liveness registry. All age calculations use PostgreSQL time. */
export class PostgresProviderWorkerRegistry {
  constructor(private readonly pool: Pool, private readonly heartbeatMaxAgeSeconds = 30) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
    if (!Number.isSafeInteger(heartbeatMaxAgeSeconds) || heartbeatMaxAgeSeconds < 5 || heartbeatMaxAgeSeconds > 3600) {
      throw new TypeError("heartbeatMaxAgeSeconds must be between 5 and 3600.");
    }
  }
  async start(workerId: string): Promise<void> {
    if (!UUID.test(workerId)) throw new TypeError("workerId must be a UUID.");
    const result = await this.pool.query(
      "INSERT INTO provider_worker_instances (worker_id, started_at, last_seen_at, stopped_at, health_status, last_error_code) " +
      "VALUES ($1::uuid, clock_timestamp(), clock_timestamp(), NULL, 'starting', NULL) " +
      "ON CONFLICT (worker_id) DO NOTHING RETURNING worker_id", [workerId]);
    if (result.rowCount !== 1) throw new Error("Provider worker instance ID is already registered.");
  }
  async heartbeat(workerId: string, health: "healthy" | "degraded" = "healthy", errorCode?: string): Promise<void> {
    if (!UUID.test(workerId) || (errorCode !== undefined && !ERROR_CODE.test(errorCode))) {
      throw new TypeError("Invalid provider worker heartbeat.");
    }
    const result = await this.pool.query(
      "UPDATE provider_worker_instances SET last_seen_at = clock_timestamp(), health_status = $2, last_error_code = $3 " +
      "WHERE worker_id = $1::uuid AND stopped_at IS NULL", [workerId, health, errorCode ?? null]);
    if (result.rowCount !== 1) throw new Error("Provider worker instance is not active.");
  }
  async stop(workerId: string): Promise<void> {
    if (!UUID.test(workerId)) throw new TypeError("workerId must be a UUID.");
    await this.pool.query(
      "UPDATE provider_worker_instances SET last_seen_at = clock_timestamp(), stopped_at = clock_timestamp(), " +
      "health_status = 'stopped', last_error_code = NULL WHERE worker_id = $1::uuid AND stopped_at IS NULL", [workerId]);
  }
  async getSummary(): Promise<ProviderWorkerSummary> {
    const result = await this.pool.query<{
      active_workers: number; stale_workers: number; stopped_workers: number;
      oldest_heartbeat_age_seconds: number | null;
    }>(
      "SELECT COUNT(*) FILTER (WHERE stopped_at IS NULL AND last_seen_at > clock_timestamp() - ($1 * INTERVAL '1 second'))::int AS active_workers, " +
      "COUNT(*) FILTER (WHERE stopped_at IS NULL AND last_seen_at <= clock_timestamp() - ($1 * INTERVAL '1 second'))::int AS stale_workers, " +
      "COUNT(*) FILTER (WHERE stopped_at IS NOT NULL)::int AS stopped_workers, " +
      "EXTRACT(EPOCH FROM (clock_timestamp() - MIN(last_seen_at) FILTER (WHERE stopped_at IS NULL)))::int AS oldest_heartbeat_age_seconds " +
      "FROM provider_worker_instances", [this.heartbeatMaxAgeSeconds]);
    const row = result.rows[0];
    return {
      activeWorkers: row?.active_workers ?? 0, staleWorkers: row?.stale_workers ?? 0,
      stoppedWorkers: row?.stopped_workers ?? 0,
      oldestHeartbeatAgeSeconds: row?.oldest_heartbeat_age_seconds ?? null,
      heartbeatMaxAgeSeconds: this.heartbeatMaxAgeSeconds,
    };
  }
}
