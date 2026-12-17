import type { Pool } from "pg";
import type { AdmissionStore, ConsumeGrantCommand, ConsumeGrantResult } from "./admission.js";

/**
 * PostgreSQL-backed, cross-process admission replay store.
 *
 * Reservation state transition and unique jti insertion are committed in one
 * transaction. Reservation expiry is evaluated using the database clock.
 */
export class PostgresAdmissionStore implements AdmissionStore, ReservationCreationStore {
  constructor(
    private readonly pool: Pool,
    private readonly serverHeartbeatMaxAgeSeconds = 30,
  ) {
    if (!Number.isSafeInteger(serverHeartbeatMaxAgeSeconds) ||
        serverHeartbeatMaxAgeSeconds < 5 || serverHeartbeatMaxAgeSeconds > 3600) {
      throw new TypeError("Invalid Dedicated Server heartbeat age.");
    }
  }

  async createOrGetReservation(
    command: CreateReservationCommand,
    issuanceFingerprint: string,
    protectedGrantToken: string,
  ): Promise<CreateReservationResult> {
    if (!/^[0-9a-f]{64}$/.test(issuanceFingerprint) ||
        typeof protectedGrantToken !== "string" || protectedGrantToken.length < 1 ||
        protectedGrantToken.length > 16_384 ||
        !Number.isSafeInteger(command.expiresAtSeconds) || command.expiresAtSeconds <= 0 ||
        !Number.isSafeInteger(command.serverProcessGeneration) || command.serverProcessGeneration < 0) {
      throw new TypeError("Invalid idempotent reservation issuance data.");
    }
    const client = await this.pool.connect();
    let transactionOpen = false;
    let releaseError: Error | undefined;
    try {
      transactionOpen = true;
      await client.query("BEGIN");

      // Serialize reservation issuance with server drain/termination and allocation writes.
      const server = await client.query<{ status: string; heartbeat_fresh: boolean; process_generation: string }>(
        "SELECT status, process_generation, (last_heartbeat_at > clock_timestamp() - ($2 * INTERVAL '1 second')) AS heartbeat_fresh " +
        "FROM server_instances WHERE server_instance_id::text = $1 FOR UPDATE",
        [command.serverInstanceId, this.serverHeartbeatMaxAgeSeconds],
      );
      const serverRow = server.rows[0];
      if (!serverRow || !["allocated", "in_match", "draining"].includes(serverRow.status) ||
          serverRow.heartbeat_fresh !== true ||
          Number(serverRow.process_generation) !== command.serverProcessGeneration) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "allocation_request_conflict" };
      }

      const allocation = await client.query(
        "SELECT allocation_request_id FROM match_allocations " +
        "WHERE allocation_request_id = $1 AND account_id = $2 AND match_id = $3 " +
        "AND server_instance_id = $4 AND server_process_generation = $5 AND status = 'allocated' " +
        "AND expires_at > clock_timestamp() AND to_timestamp($6) > clock_timestamp() " +
        "AND to_timestamp($6) <= expires_at FOR UPDATE",
        [command.allocationRequestId, command.accountId, command.matchId, command.serverInstanceId, command.serverProcessGeneration, command.expiresAtSeconds],
      );
      if (allocation.rowCount !== 1) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "allocation_request_conflict" };
      }

      // A draining server may recover an already-issued grant after response loss,
      // but must not receive a new player reservation.
      if (serverRow.status !== "draining") {
        const inserted = await client.query<{ reservation_id: string }>(
          "INSERT INTO admission_reservations " +
          "(reservation_id, allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, expires_at, " +
          "issuance_fingerprint, protected_grant_token) " +
          "VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7), $8, $9) " +
          "ON CONFLICT (allocation_request_id) WHERE allocation_request_id IS NOT NULL DO NOTHING " +
          "RETURNING reservation_id",
          [command.reservationId, command.allocationRequestId, command.accountId,
            command.matchId, command.serverInstanceId, command.serverProcessGeneration, command.expiresAtSeconds,
            issuanceFingerprint, protectedGrantToken],
        );
        if (inserted.rowCount === 1) {
          await client.query("COMMIT");
          transactionOpen = false;
          return { status: "created" };
        }
  
      }

      const existing = await client.query<{
        reservation_id: string;
        account_id: string;
        match_id: string;
        server_instance_id: string;
        server_process_generation: string;
        issuance_fingerprint: string | null;
        protected_grant_token: string | null;
        expires_at: Date;
        status: string;
        is_active: boolean;
      }>(
        "SELECT reservation_id, account_id, match_id, server_instance_id, server_process_generation, " +
        "issuance_fingerprint, protected_grant_token, expires_at, status, " +
        "(expires_at > clock_timestamp()) AS is_active " +
        "FROM admission_reservations WHERE allocation_request_id = $1 FOR UPDATE",
        [command.allocationRequestId],
      );
      const row = existing.rows[0];
      if (!row || row.account_id !== command.accountId || row.match_id !== command.matchId ||
          row.server_instance_id !== command.serverInstanceId ||
          Number(row.server_process_generation) !== command.serverProcessGeneration ||
          row.issuance_fingerprint !== issuanceFingerprint || !row.protected_grant_token ||
          row.status !== "reserved" || !row.is_active) {
        await client.query("COMMIT");
        transactionOpen = false;
        return { status: "allocation_request_conflict" };
      }
      await client.query("COMMIT");
      transactionOpen = false;
      return {
        status: "reused",
        reservationId: row.reservation_id,
        protectedGrantToken: row.protected_grant_token,
        expiresAtSeconds: Math.floor(new Date(row.expires_at).getTime() / 1000),
      };
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK").catch(rollbackError => {
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error("PostgreSQL transaction rollback failed.");
        });
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }

  async consumeGrant(command: ConsumeGrantCommand): Promise<ConsumeGrantResult> {
    const client = await this.pool.connect();
    let transactionOpen = false;
    let releaseError: Error | undefined;

    try {
      transactionOpen = true;
      await client.query("BEGIN");

      // Lock the authoritative server row first. Credential rotation takes the
      // same lock, so a stale process cannot race a successful redemption.
      const server = await client.query<{
        process_generation: string;
        status: string;
        heartbeat_fresh: boolean;
      }>(
        "SELECT process_generation, status, " +
        "(last_heartbeat_at > clock_timestamp() - ($2 * INTERVAL '1 second')) AS heartbeat_fresh " +
        "FROM server_instances WHERE server_instance_id::text = $1 FOR UPDATE",
        [command.serverInstanceId, this.serverHeartbeatMaxAgeSeconds],
      );
      const serverRow = server.rows[0];
      if (!serverRow || !["allocated", "in_match", "draining"].includes(serverRow.status) ||
          serverRow.heartbeat_fresh !== true) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "reservation_mismatch" };
      }
      if (Number(serverRow.process_generation) !== command.serverProcessGeneration) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "stale_process" };
      }

      const reservationUpdate = await client.query<{ reservation_id: string }>(
        "UPDATE admission_reservations " +
        "SET status = 'consumed', consumed_at = clock_timestamp(), protected_grant_token = NULL " +
        "WHERE reservation_id = $1 AND account_id = $2 AND match_id = $3 " +
        "AND server_instance_id = $4 AND server_process_generation = $5 AND status = 'reserved' " +
        "AND expires_at > clock_timestamp() RETURNING reservation_id",
        [command.reservationId, command.accountId, command.matchId, command.serverInstanceId, command.serverProcessGeneration],
      );

      if (reservationUpdate.rowCount !== 1) {
        const existing = await client.query<{
          account_id: string;
          match_id: string;
          server_instance_id: string;
          status: string;
          is_expired: boolean;
        }>(
          "SELECT account_id, match_id, server_instance_id, status, " +
          "(expires_at <= clock_timestamp()) AS is_expired " +
          "FROM admission_reservations WHERE reservation_id = $1",
          [command.reservationId],
        );

        await client.query("ROLLBACK");
        transactionOpen = false;

        const row = existing.rows[0];
        if (!row || row.account_id !== command.accountId || row.match_id !== command.matchId ||
          row.server_instance_id !== command.serverInstanceId) {
          return { status: "reservation_mismatch" };
        }
        if (row.status === "consumed") return { status: "already_consumed" };
        if (row.status === "reserved" && row.is_expired) return { status: "reservation_expired" };
        return { status: "reservation_mismatch" };
      }

      const activeAllocation = await client.query(
        "SELECT 1 FROM match_allocations WHERE account_id = $1 AND match_id = $2 " +
        "AND server_instance_id = $3 AND server_process_generation = $4 " +
        "AND status = 'allocated' AND expires_at > clock_timestamp()",
        [command.accountId, command.matchId, command.serverInstanceId, command.serverProcessGeneration],
      );
      if (activeAllocation.rowCount !== 1) {
        await client.query("ROLLBACK");
        transactionOpen = false;
        return { status: "reservation_mismatch" };
      }

      try {
        await client.query(
          "INSERT INTO consumed_admission_grants " +
          "(jti, reservation_id, account_id, match_id, server_instance_id, grant_expires_at) " +
          "VALUES ($1, $2, $3, $4, $5, to_timestamp($6))",
          [command.grantId, command.reservationId, command.accountId, command.matchId,
            command.serverInstanceId, command.grantExpiresAtSeconds],
        );
      } catch (error) {
        if (isUniqueViolation(error)) {
          await client.query("ROLLBACK");
          transactionOpen = false;
          return { status: "already_consumed" };
        }
        throw error;
      }

      await client.query("COMMIT");
      transactionOpen = false;
      return { status: "consumed" };
    } catch (error) {
      if (transactionOpen) {
        await client.query("ROLLBACK").catch(rollbackError => {
          releaseError = rollbackError instanceof Error
            ? rollbackError
            : new Error("PostgreSQL transaction rollback failed.");
        });
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    "code" in error && (error as { code?: unknown }).code === "23505";
}


export interface CreateReservationCommand {
  reservationId: string;
  allocationRequestId: string;
  accountId: string;
  matchId: string;
  serverInstanceId: string;
  serverProcessGeneration: number;
  expiresAtSeconds: number;
}

export type CreateReservationResult =
  | { status: "created" }
  | { status: "reused"; reservationId: string; protectedGrantToken: string; expiresAtSeconds: number }
  | { status: "allocation_request_conflict" };

export interface ReservationCreationStore {
  createOrGetReservation(
    command: CreateReservationCommand,
    issuanceFingerprint: string,
    protectedGrantToken: string,
  ): Promise<CreateReservationResult>;
}

function isUniqueViolationForConstraint(error: unknown, constraint: string): boolean {
  if (error === null || typeof error !== "object" || !("constraint" in error)) return false;
  return isUniqueViolation(error) && error.constraint === constraint;
}
