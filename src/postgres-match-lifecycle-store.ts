import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export type MatchOutcome = "team_0_win" | "team_1_win" | "draw" | "no_contest";

interface MatchLifecycleBaseCommand {
  matchId: string;
  processGeneration: number;
  sequence: number;
}
export type MatchLifecycleCommand =
  | (MatchLifecycleBaseCommand & { event: "started" | "renew" })
  | (MatchLifecycleBaseCommand & { event: "completed"; outcome: MatchOutcome });

export type MatchLifecycleResult =
  | { status: "accepted"; event: "started" | "renewed" | "completed"; leaseExpiresAt?: string; outcome?: MatchOutcome; idempotent: boolean }
  | { status: "server_not_found" | "stale_process" | "server_not_ready" | "match_not_found" | "match_conflict" | "replayed" };

const HEARTBEAT_TOKEN_PATTERN = /^pszsrv_[A-Za-z0-9_-]{43}$/;
const PROCESS_CREDENTIAL_PATTERN = /^pszproc_[A-Za-z0-9_-]{43}$/;
const MATCH_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface TransactionReleaseState {
  discardError?: Error;
}

/**
 * Preserve the operation failure while ensuring a client with an uncertain
 * transaction state is discarded instead of returned to the pool.
 */
async function rollbackPreservingError(
  client: PoolClient,
  operationError: unknown,
  releaseState: TransactionReleaseState,
): Promise<never> {
  try {
    await client.query("ROLLBACK");
  } catch (rollbackError) {
    const discardError = rollbackError instanceof Error
      ? rollbackError
      : new Error("PostgreSQL transaction rollback failed.", { cause: rollbackError });
    releaseState.discardError = discardError;
    throw new AggregateError(
      [operationError, rollbackError],
      "PostgreSQL operation failed and its transaction rollback also failed; the connection will be discarded.",
      { cause: operationError },
    );
  }
  throw operationError;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Match lifecycle writes are scoped to the currently enrolled Dedicated Server
 * process. The start event converts the short admission window into a rolling
 * 120-second lease; renewals extend all ten player allocations atomically.
 */
export class PostgresMatchLifecycleStore {
  constructor(
    private readonly pool: Pool,
    private readonly serverHeartbeatMaxAgeSeconds: number,
  ) {
    if (!pool || !Number.isSafeInteger(serverHeartbeatMaxAgeSeconds) ||
        serverHeartbeatMaxAgeSeconds < 5 || serverHeartbeatMaxAgeSeconds > 3600) {
      throw new TypeError("A PostgreSQL pool and valid heartbeat age are required.");
    }
  }

  async recordLifecycleEvent(
    heartbeatToken: string,
    processCredential: string,
    command: MatchLifecycleCommand,
  ): Promise<MatchLifecycleResult> {
    if (typeof heartbeatToken !== "string" || !HEARTBEAT_TOKEN_PATTERN.test(heartbeatToken) ||
        typeof processCredential !== "string" || !PROCESS_CREDENTIAL_PATTERN.test(processCredential) ||
        !command || typeof command !== "object" ||
        typeof command.matchId !== "string" || !MATCH_ID_PATTERN.test(command.matchId) ||
        !["started", "renew", "completed"].includes(command.event) ||
        (command.event === "completed" && !["team_0_win", "team_1_win", "draw", "no_contest"].includes(command.outcome)) ||
        !Number.isSafeInteger(command.processGeneration) || command.processGeneration < 1 ||
        !Number.isSafeInteger(command.sequence) || command.sequence < 0) {
      throw new TypeError("Invalid Dedicated Server match lifecycle command.");
    }

    const client: PoolClient = await this.pool.connect();
    const releaseState: TransactionReleaseState = {};
    let transactionOpen = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;

      // Resolve the server identity without taking a row lock, then acquire the
      // per-match advisory lock, server row, and match row in that order.
      const identity = await client.query<{ server_instance_id: string }>(
        "SELECT server_instance_id FROM server_instances " +
        "WHERE heartbeat_token_hash = $1 AND admission_credential_hash = $2 " +
        "AND status <> 'terminated'",
        [hashToken(heartbeatToken), hashToken(processCredential)],
      );
      const serverInstanceId = identity.rows[0]?.server_instance_id;
      if (!serverInstanceId) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "server_not_found" };
      }

      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["match:" + command.matchId],
      );

      const serverResult = await client.query<{
        status: string;
        process_generation: string;
        heartbeat_fresh: boolean;
      }>(
        "SELECT status, process_generation, " +
        "(last_heartbeat_at > clock_timestamp() - ($3 * INTERVAL '1 second')) AS heartbeat_fresh " +
        "FROM server_instances WHERE server_instance_id = $1::uuid " +
        "AND heartbeat_token_hash = $2 AND admission_credential_hash = $4 FOR UPDATE",
        [serverInstanceId, hashToken(heartbeatToken), this.serverHeartbeatMaxAgeSeconds,
          hashToken(processCredential)],
      );
      const server = serverResult.rows[0];
      if (!server) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "server_not_found" };
      }
      if (Number(server.process_generation) !== command.processGeneration) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "stale_process" };
      }
      if (!server.heartbeat_fresh ||
          !["allocated", "in_match", "draining", "ready"].includes(server.status)) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "server_not_ready" };
      }

      const matchResult = await client.query<{
        status: string;
        server_instance_id: string | null;
        lifecycle_sequence: string;
        last_lifecycle_event: string | null;
        lease_expires_at: Date | null;
        lease_active: boolean;
      }>(
        "SELECT status, server_instance_id, lifecycle_sequence, last_lifecycle_event, lease_expires_at, " +
        "(lease_expires_at > clock_timestamp()) AS lease_active " +
        "FROM matchmaking_matches WHERE match_id = $1::uuid FOR UPDATE",
        [command.matchId],
      );
      const match = matchResult.rows[0];
      if (!match) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "match_not_found" };
      }
      if (match.server_instance_id !== serverInstanceId) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "match_conflict" };
      }
      if (server.status === "ready" && match.status !== "completed") {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "server_not_ready" };
      }

      const currentSequence = Number(match.lifecycle_sequence);
      if (command.sequence === currentSequence && match.last_lifecycle_event === command.event) {
        if (command.event === "completed") {
          const prior = await client.query<{ outcome: MatchOutcome }>(
            "SELECT outcome FROM matchmaking_match_results WHERE match_id = $1::uuid " +
            "AND server_instance_id = $2::uuid AND server_process_generation = $3",
            [command.matchId, serverInstanceId, command.processGeneration],
          );
          const released = await client.query<{ allocation_count: number; total_allocation_count: number }>(
            "SELECT COUNT(*)::int AS total_allocation_count, " +
            "COUNT(*) FILTER (WHERE status = 'released' AND server_instance_id = $2 " +
            "AND server_process_generation = $3)::int AS allocation_count " +
            "FROM match_allocations WHERE match_id = $1::text",
            [command.matchId, serverInstanceId, command.processGeneration],
          );
          const outstandingReservations = await client.query<{ count: number }>(
            "SELECT COUNT(*)::int AS count FROM admission_reservations " +
            "WHERE match_id = $1 AND server_instance_id = $2 AND server_process_generation = $3 " +
            "AND status = 'reserved' AND expires_at > clock_timestamp()",
            [command.matchId, serverInstanceId, command.processGeneration],
          );
          if (match.status === "completed" && prior.rows[0]?.outcome === command.outcome &&
              released.rows[0]?.total_allocation_count === 10 && released.rows[0]?.allocation_count === 10 &&
              outstandingReservations.rows[0]?.count === 0) {
            await client.query("COMMIT");
            transactionOpen = false;
            return { status: "accepted", event: "completed", outcome: command.outcome, idempotent: true };
          }
          await client.query("COMMIT");
          transactionOpen = false;
          return { status: "match_conflict" };
        }
        const expectedStatus = "in_progress";
        const active = await client.query<{
          allocation_count: number;
          roster_allocation_count: number;
          lease_expires_at: Date | null;
        }>(
          "SELECT COUNT(*)::int AS allocation_count, " +
          "COUNT(player.account_id)::int AS roster_allocation_count, MIN(allocation.expires_at) AS lease_expires_at " +
          "FROM match_allocations AS allocation LEFT JOIN matchmaking_match_players AS player " +
          "ON player.match_id = $1::uuid AND player.account_id = allocation.account_id " +
          "WHERE allocation.match_id = $1::text AND allocation.server_instance_id = $2 " +
          "AND allocation.server_process_generation = $3 AND allocation.status = 'allocated' " +
          "AND allocation.expires_at > clock_timestamp()",
          [command.matchId, serverInstanceId, command.processGeneration],
        );
        const row = active.rows[0];
        if (match.status === expectedStatus && row?.allocation_count === 10 &&
            row.roster_allocation_count === 10 && row.lease_expires_at) {
          await client.query("COMMIT");
          transactionOpen = false;
          return {
            status: "accepted",
            event: command.event === "started" ? "started" : "renewed",
            leaseExpiresAt: row.lease_expires_at.toISOString(),
            idempotent: true,
          };
        }
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "match_conflict" };
      }
      if (command.sequence <= currentSequence) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "replayed" };
      }
      if (command.event === "completed") {
        if (match.status !== "in_progress" || !match.lease_active) {
          await client.query("COMMIT");
          transactionOpen = false;
          return { status: "match_conflict" };
        }
        const active = await client.query<{
          total_allocation_count: number; allocation_count: number; roster_allocation_count: number;
        }>(
          "SELECT COUNT(*)::int AS total_allocation_count, " +
          "COUNT(*) FILTER (WHERE allocation.server_instance_id = $2 AND allocation.server_process_generation = $3 " +
          "AND allocation.status = 'allocated' AND allocation.expires_at > clock_timestamp())::int AS allocation_count, " +
          "COUNT(player.account_id) FILTER (WHERE allocation.server_instance_id = $2 " +
          "AND allocation.server_process_generation = $3 AND allocation.status = 'allocated' " +
          "AND allocation.expires_at > clock_timestamp())::int AS roster_allocation_count " +
          "FROM match_allocations AS allocation LEFT JOIN matchmaking_match_players AS player " +
          "ON player.match_id = $1::uuid AND player.account_id = allocation.account_id " +
          "WHERE allocation.match_id = $1::text",
          [command.matchId, serverInstanceId, command.processGeneration],
        );
        if (active.rows[0]?.total_allocation_count !== 10 ||
            active.rows[0]?.allocation_count !== 10 || active.rows[0]?.roster_allocation_count !== 10) {
          await client.query("COMMIT");
          transactionOpen = false;
          return { status: "match_conflict" };
        }
        const released = await client.query(
          "UPDATE match_allocations SET status = 'released' " +
          "WHERE match_id = $1::text AND server_instance_id = $2 AND server_process_generation = $3 " +
          "AND status = 'allocated' AND expires_at > clock_timestamp()",
          [command.matchId, serverInstanceId, command.processGeneration],
        );
        if (released.rowCount !== 10) throw new Error("The complete match allocation set could not be released.");
        await client.query(
          "UPDATE admission_reservations SET status = CASE WHEN expires_at <= clock_timestamp() " +
          "THEN 'expired' ELSE 'cancelled' END, protected_grant_token = NULL " +
          "WHERE match_id = $1 AND server_instance_id = $2 AND server_process_generation = $3 " +
          "AND status = 'reserved'",
          [command.matchId, serverInstanceId, command.processGeneration],
        );
        await client.query(
          "INSERT INTO matchmaking_match_results " +
          "(match_id, server_instance_id, server_process_generation, outcome, lifecycle_sequence) " +
          "VALUES ($1::uuid, $2::uuid, $3, $4, $5)",
          [command.matchId, serverInstanceId, command.processGeneration, command.outcome, command.sequence],
        );
        await client.query(
          "UPDATE matchmaking_matches SET status = 'completed', completed_at = clock_timestamp(), " +
          "last_lifecycle_event = 'completed', lifecycle_sequence = $2, lease_expires_at = NULL, " +
          "updated_at = clock_timestamp() WHERE match_id = $1::uuid",
          [command.matchId, command.sequence],
        );
        if (server.status === "in_match") {
          // Require a post-completion heartbeat before making this instance reusable.
          await client.query(
            "UPDATE server_instances SET status = 'allocated', updated_at = clock_timestamp() " +
            "WHERE server_instance_id = $1::uuid AND status = 'in_match'",
            [serverInstanceId],
          );
        }
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "accepted", event: "completed", outcome: command.outcome, idempotent: false };
      }

      if ((command.event === "started" && match.status !== "allocated") ||
          (command.event === "renew" && match.status !== "in_progress")) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "match_conflict" };
      }

      const roster = await client.query<{ player_count: number }>(
        "SELECT COUNT(*)::int AS player_count FROM matchmaking_match_players WHERE match_id = $1::uuid",
        [command.matchId],
      );
      if (roster.rows[0]?.player_count !== 10) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "match_conflict" };
      }

      const allocations = await client.query<{
        allocation_count: number;
        roster_allocation_count: number;
      }>(
        "SELECT COUNT(*)::int AS allocation_count, COUNT(player.account_id)::int AS roster_allocation_count " +
        "FROM match_allocations AS allocation LEFT JOIN matchmaking_match_players AS player " +
        "ON player.match_id = $1::uuid AND player.account_id = allocation.account_id " +
        "WHERE allocation.match_id = $1::text AND allocation.server_instance_id = $2 " +
        "AND allocation.server_process_generation = $3 AND allocation.status = 'allocated' " +
        "AND allocation.expires_at > clock_timestamp()",
        [command.matchId, serverInstanceId, command.processGeneration],
      );
      if (allocations.rows[0]?.allocation_count !== 10 ||
          allocations.rows[0]?.roster_allocation_count !== 10) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "match_conflict" };
      }

      const extended = await client.query<{ lease_expires_at: Date }>(
        "WITH lease AS (SELECT clock_timestamp() + interval '120 seconds' AS expires_at) " +
        "UPDATE match_allocations AS allocation SET expires_at = lease.expires_at FROM lease " +
        "WHERE allocation.match_id = $1::text AND allocation.server_instance_id = $2 " +
        "AND allocation.server_process_generation = $3 AND allocation.status = 'allocated' " +
        "AND allocation.expires_at > clock_timestamp() " +
        "RETURNING allocation.expires_at AS lease_expires_at",
        [command.matchId, serverInstanceId, command.processGeneration],
      );
      if (extended.rowCount !== 10) throw new Error("The complete match allocation lease could not be extended.");
      const leaseExpiresAt = extended.rows[0]!.lease_expires_at.toISOString();

      await client.query(
        "UPDATE matchmaking_matches SET status = 'in_progress', " +
        "started_at = CASE WHEN $2 = 'started' THEN COALESCE(started_at, clock_timestamp()) ELSE started_at END, " +
        "last_lifecycle_event = $2, lifecycle_sequence = $3, lease_expires_at = $4, " +
        "updated_at = clock_timestamp() WHERE match_id = $1::uuid",
        [command.matchId, command.event, command.sequence, leaseExpiresAt],
      );
      if (server.status === "allocated") {
        await client.query(
          "UPDATE server_instances SET status = 'in_match', updated_at = clock_timestamp() " +
          "WHERE server_instance_id = $1::uuid AND status = 'allocated'",
          [serverInstanceId],
        );
      }

      await client.query("COMMIT");
      transactionOpen = false;
      return {
        status: "accepted",
        event: command.event === "started" ? "started" : "renewed",
        leaseExpiresAt,
        idempotent: false,
      };
    } catch (error) {
      if (transactionOpen) return await rollbackPreservingError(client, error, releaseState);
      throw error;
    } finally {
      client.release(releaseState.discardError);
    }
  }
}
