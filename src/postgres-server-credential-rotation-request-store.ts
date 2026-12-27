import type { Pool } from "pg";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface EnqueueServerCredentialRotationRequest {
  serverInstanceId: string;
  operationId: string;
  expectedProcessGeneration: number;
}

export interface ServerCredentialRotationRequestState {
  operationId: string;
  serverInstanceId: string;
  expectedProcessGeneration: number;
  requestStatus: "pending" | "processing" | "retry_wait" | "accepted" | "rejected" | "dead_letter" | "cancelled";
  operationStatus?: string;
  phase?: string;
}

export type EnqueueServerCredentialRotationResult =
  | { status: "queued"; request: ServerCredentialRotationRequestState }
  | { status: "existing"; request: ServerCredentialRotationRequestState }
  | { status: "not_found" }
  | { status: "generation_conflict" }
  | { status: "idempotency_conflict" }
  | { status: "already_pending" };

/**
 * Durable API ingress for official Dedicated Server credential rotation.
 * This store accepts intent only: it never creates or handles credential material.
 */
export class PostgresServerCredentialRotationRequestStore {
  constructor(private readonly pool: Pool) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
  }

  async enqueue(input: EnqueueServerCredentialRotationRequest): Promise<EnqueueServerCredentialRotationResult> {
    if (!input || typeof input !== "object" ||
        !UUID.test(input.serverInstanceId) || !UUID.test(input.operationId) ||
        !Number.isSafeInteger(input.expectedProcessGeneration) ||
        input.expectedProcessGeneration < 0 || input.expectedProcessGeneration >= Number.MAX_SAFE_INTEGER) {
      throw new TypeError("Invalid server credential rotation request.");
    }

    // Resolve an already-used idempotency key before checking the requested server.
    // A key bound to another server must remain a conflict even if that supplied server ID is unknown.
    const prior = await this.pool.query<{
      operation_id: string;
      server_instance_id: string;
      expected_process_generation: string;
      request_status: ServerCredentialRotationRequestState["requestStatus"];
      operation_status: string | null;
      phase: string | null;
    }>(
      "SELECT r.operation_id, r.server_instance_id, r.expected_process_generation, r.status AS request_status, " +
      "o.status AS operation_status, o.phase " +
      "FROM server_credential_rotation_requests r " +
      "LEFT JOIN server_credential_rotation_operations o ON o.operation_id = r.operation_id " +
      "WHERE r.operation_id = $1::uuid",
      [input.operationId],
    );
    const priorRow = prior.rows[0];
    if (priorRow) {
      if (priorRow.server_instance_id !== input.serverInstanceId ||
          Number(priorRow.expected_process_generation) !== input.expectedProcessGeneration) {
        return { status: "idempotency_conflict" };
      }
      return {
        status: "existing",
        request: {
          operationId: priorRow.operation_id,
          serverInstanceId: priorRow.server_instance_id,
          expectedProcessGeneration: Number(priorRow.expected_process_generation),
          requestStatus: priorRow.request_status,
          ...(priorRow.operation_status ? { operationStatus: priorRow.operation_status } : {}),
          ...(priorRow.phase ? { phase: priorRow.phase } : {}),
        },
      };
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      // This is the common serialization lock used by inbox admission and operation creation.
      const serverResult = await client.query<{ process_generation: string }>(
        "SELECT process_generation FROM server_instances WHERE server_instance_id = $1::uuid FOR UPDATE",
        [input.serverInstanceId],
      );
      const server = serverResult.rows[0];
      if (!server) {
        await client.query("COMMIT");
        return { status: "not_found" };
      }

      const existingRequest = await client.query<{
        operation_id: string;
        server_instance_id: string;
        expected_process_generation: string;
        request_status: ServerCredentialRotationRequestState["requestStatus"];
        operation_status: string | null;
        phase: string | null;
      }>(
        "SELECT r.operation_id, r.server_instance_id, r.expected_process_generation, r.status AS request_status, " +
        "o.status AS operation_status, o.phase " +
        "FROM server_credential_rotation_requests r " +
        "LEFT JOIN server_credential_rotation_operations o ON o.operation_id = r.operation_id " +
        "WHERE r.operation_id = $1::uuid FOR UPDATE OF r",
        [input.operationId],
      );
      const requestRow = existingRequest.rows[0];
      if (requestRow) {
        const sameIdentity = requestRow.server_instance_id === input.serverInstanceId &&
          Number(requestRow.expected_process_generation) === input.expectedProcessGeneration;
        if (!sameIdentity) {
          await client.query("COMMIT");
          return { status: "idempotency_conflict" };
        }
        await client.query("COMMIT");
        return {
          status: "existing",
          request: {
            operationId: requestRow.operation_id,
            serverInstanceId: requestRow.server_instance_id,
            expectedProcessGeneration: Number(requestRow.expected_process_generation),
            requestStatus: requestRow.request_status,
            ...(requestRow.operation_status ? { operationStatus: requestRow.operation_status } : {}),
            ...(requestRow.phase ? { phase: requestRow.phase } : {}),
          },
        };
      }

      // Defensive idempotency check against the operation table as well. The operation
      // primary key is the durable tombstone if inbox retention ever changes in the future.
      const existingOperation = await client.query<{
        operation_id: string;
        server_instance_id: string;
        expected_process_generation: string;
        status: string;
        phase: string;
      }>(
        "SELECT operation_id, server_instance_id, expected_process_generation, status, phase " +
        "FROM server_credential_rotation_operations WHERE operation_id = $1::uuid",
        [input.operationId],
      );
      const operationRow = existingOperation.rows[0];
      if (operationRow) {
        const sameIdentity = operationRow.server_instance_id === input.serverInstanceId &&
          Number(operationRow.expected_process_generation) === input.expectedProcessGeneration;
        if (!sameIdentity) {
          await client.query("COMMIT");
          return { status: "idempotency_conflict" };
        }
        await client.query("COMMIT");
        return {
          status: "existing",
          request: {
            operationId: operationRow.operation_id,
            serverInstanceId: operationRow.server_instance_id,
            expectedProcessGeneration: Number(operationRow.expected_process_generation),
            requestStatus: "accepted",
            operationStatus: operationRow.status,
            phase: operationRow.phase,
          },
        };
      }

      if (BigInt(server.process_generation) !== BigInt(input.expectedProcessGeneration)) {
        await client.query("COMMIT");
        return { status: "generation_conflict" };
      }

      const unresolved = await client.query(
        "SELECT 1 FROM server_credential_rotation_operations " +
        "WHERE server_instance_id = $1::uuid " +
        "AND status IN ('pending', 'processing', 'retry_wait', 'dead_letter', 'recovery_required') " +
        "LIMIT 1",
        [input.serverInstanceId],
      );
      if (unresolved.rowCount) {
        await client.query("COMMIT");
        return { status: "already_pending" };
      }

      await client.query(
        "INSERT INTO server_credential_rotation_requests " +
        "(operation_id, server_instance_id, expected_process_generation) VALUES ($1::uuid, $2::uuid, $3)",
        [input.operationId, input.serverInstanceId, input.expectedProcessGeneration],
      );
      await client.query("COMMIT");
      return {
        status: "queued",
        request: {
          operationId: input.operationId,
          serverInstanceId: input.serverInstanceId,
          expectedProcessGeneration: input.expectedProcessGeneration,
          requestStatus: "pending",
        },
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      const code = typeof error === "object" && error !== null && "code" in error
        ? String((error as { code: unknown }).code)
        : "";
      if (code === "23505") {
        const duplicate = await this.pool.query<{
          operation_id: string;
          server_instance_id: string;
          expected_process_generation: string;
          request_status: ServerCredentialRotationRequestState["requestStatus"];
          operation_status: string | null;
          phase: string | null;
        }>(
          "SELECT r.operation_id, r.server_instance_id, r.expected_process_generation, r.status AS request_status, " +
          "o.status AS operation_status, o.phase " +
          "FROM server_credential_rotation_requests r " +
          "LEFT JOIN server_credential_rotation_operations o ON o.operation_id = r.operation_id " +
          "WHERE r.operation_id = $1::uuid",
          [input.operationId],
        );
        const duplicateRow = duplicate.rows[0];
        if (duplicateRow) {
          if (duplicateRow.server_instance_id !== input.serverInstanceId ||
              Number(duplicateRow.expected_process_generation) !== input.expectedProcessGeneration) {
            return { status: "idempotency_conflict" };
          }
          return {
            status: "existing",
            request: {
              operationId: duplicateRow.operation_id,
              serverInstanceId: duplicateRow.server_instance_id,
              expectedProcessGeneration: Number(duplicateRow.expected_process_generation),
              requestStatus: duplicateRow.request_status,
              ...(duplicateRow.operation_status ? { operationStatus: duplicateRow.operation_status } : {}),
              ...(duplicateRow.phase ? { phase: duplicateRow.phase } : {}),
            },
          };
        }
        const activeRequest = await this.pool.query(
          "SELECT 1 FROM server_credential_rotation_requests " +
          "WHERE server_instance_id = $1::uuid " +
          "AND status IN ('pending', 'processing', 'retry_wait', 'dead_letter') LIMIT 1",
          [input.serverInstanceId],
        );
        if (activeRequest.rowCount) return { status: "already_pending" };
        throw error;
      }
      throw error;
    } finally {
      client.release();
    }
  }
}
