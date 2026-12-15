import type { Pool } from "pg";
import type { AdmissionStore, ConsumeGrantCommand, ConsumeGrantResult } from "./admission.js";

/**
 * PostgreSQL-backed, cross-process admission replay store.
 *
 * Reservation state transition and unique jti insertion are committed in one
 * transaction. Reservation expiry is evaluated using the database clock.
 */
export class PostgresAdmissionStore implements AdmissionStore, ReservationCreationStore {
  constructor(private readonly pool: Pool) {}

  async createReservation(command: CreateReservationCommand): Promise<CreateReservationResult> {
    try {
      await this.pool.query(
        "INSERT INTO admission_reservations " +
        "(reservation_id, allocation_request_id, account_id, match_id, server_instance_id, expires_at) " +
        "VALUES ($1, $2, $3, $4, $5, to_timestamp($6))",
        [command.reservationId, command.allocationRequestId, command.accountId,
          command.matchId, command.serverInstanceId, command.expiresAtSeconds],
      );
      return { status: "created" };
    } catch (error) {
      if (isUniqueViolationForConstraint(error, "admission_reservations_allocation_request_id_uidx")) {
        return { status: "allocation_request_conflict" };
      }
      throw error;
    }
  }

  async consumeGrant(command: ConsumeGrantCommand): Promise<ConsumeGrantResult> {
    const client = await this.pool.connect();
    let transactionOpen = false;

    try {
      await client.query("BEGIN");
      transactionOpen = true;

      const reservationUpdate = await client.query<{ reservation_id: string }>(
        "UPDATE admission_reservations " +
        "SET status = 'consumed', consumed_at = clock_timestamp() " +
        "WHERE reservation_id = $1 AND account_id = $2 AND match_id = $3 " +
        "AND server_instance_id = $4 AND status = 'reserved' " +
        "AND expires_at > clock_timestamp() RETURNING reservation_id",
        [command.reservationId, command.accountId, command.matchId, command.serverInstanceId],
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
        try { await client.query("ROLLBACK"); } catch { /* preserve original failure */ }
      }
      throw error;
    } finally {
      client.release();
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
  expiresAtSeconds: number;
}

export type CreateReservationResult =
  | { status: "created" }
  | { status: "allocation_request_conflict" };

export interface ReservationCreationStore {
  createReservation(command: CreateReservationCommand): Promise<CreateReservationResult>;
}

function isUniqueViolationForConstraint(error: unknown, constraint: string): boolean {
  if (error === null || typeof error !== "object" || !("constraint" in error)) return false;
  return isUniqueViolation(error) && error.constraint === constraint;
}
