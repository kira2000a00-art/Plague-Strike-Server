import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export type InventoryActorKind = "system" | "admin" | "provider";
export type InventoryGrantOrigin = "reward" | "case" | "compensation";

export interface InventoryGrantCommand {
  idempotencyKey: string;
  accountId: string;
  cosmeticId: string;
  origin: InventoryGrantOrigin;
  actorKind: InventoryActorKind;
  actorId?: string | null;
  reasonCode: string;
}

export interface InventoryRevokeCommand {
  idempotencyKey: string;
  itemInstanceId: string;
  accountId: string;
  actorKind: InventoryActorKind;
  actorId?: string | null;
  reasonCode: string;
}

export type InventoryMutationResult =
  | { status: "granted" | "revoked" | "replayed"; itemInstanceId: string }
  | { status: "conflict" | "not_found" | "inactive_definition" | "unsupported_authority" | "invalid_state" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACCOUNT_ID = /^[A-Za-z0-9._:-]{1,256}$/;
const COSMETIC_ID = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const REASON_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const ACTOR_KINDS = new Set<InventoryActorKind>(["system", "admin", "provider"]);
const GRANT_ORIGINS = new Set<InventoryGrantOrigin>(["reward", "case", "compensation"]);

function validateCommon(input: {
  idempotencyKey: string;
  actorKind: InventoryActorKind;
  actorId?: string | null;
  reasonCode: string;
}): void {
  if (typeof input.idempotencyKey !== "string" ||
      input.idempotencyKey.trim().length < 1 || input.idempotencyKey.length > 200 ||
      input.idempotencyKey !== input.idempotencyKey.trim() ||
      !ACTOR_KINDS.has(input.actorKind) ||
      (input.actorId !== undefined && input.actorId !== null &&
        (typeof input.actorId !== "string" || input.actorId.length < 1 || input.actorId.length > 128)) ||
      typeof input.reasonCode !== "string" || !REASON_CODE.test(input.reasonCode)) {
    throw new TypeError("Invalid trusted inventory command metadata.");
  }
}

async function findReplay(
  client: PoolClient,
  idempotencyKey: string,
  operationType: "grant" | "revoke",
  payload: Record<string, unknown>,
): Promise<{ matches: boolean; itemInstanceId: string } | null> {
  const result = await client.query<{ matches: boolean; result_item_instance_id: string }>(
    "SELECT request_payload = $2::jsonb AS matches, result_item_instance_id " +
    "FROM player_inventory_operations WHERE idempotency_key = $1 FOR UPDATE",
    [idempotencyKey, JSON.stringify({ operationType, ...payload })],
  );
  const row = result.rows[0];
  return row ? { matches: row.matches, itemInstanceId: row.result_item_instance_id } : null;
}

async function beginOperation(
  client: PoolClient,
  input: {
    idempotencyKey: string;
    operationType: "grant" | "revoke";
    payload: Record<string, unknown>;
    itemInstanceId: string;
    actorKind: InventoryActorKind;
    actorId: string | null;
    reasonCode: string;
  },
): Promise<"created" | "replayed" | "conflict"> {
  const requestPayload = { operationType: input.operationType, ...input.payload };
  const inserted = await client.query(
    "INSERT INTO player_inventory_operations " +
    "(operation_id, idempotency_key, operation_type, request_payload, result_item_instance_id, actor_kind, actor_id, reason_code) " +
    "VALUES ($1::uuid, $2, $3, $4::jsonb, $5::uuid, $6, $7, $8) " +
    "ON CONFLICT (idempotency_key) DO NOTHING RETURNING operation_id",
    [randomUUID(), input.idempotencyKey, input.operationType, JSON.stringify(requestPayload),
      input.itemInstanceId, input.actorKind, input.actorId, input.reasonCode],
  );
  if (inserted.rowCount === 1) return "created";
  const existing = await findReplay(client, input.idempotencyKey, input.operationType, input.payload);
  if (!existing) throw new Error("Inventory idempotency record disappeared during conflict handling.");
  return existing.matches ? "replayed" : "conflict";
}

/**
 * Trusted backend-only mutation store. Never expose these methods as client-authorized
 * routes; the caller must authenticate and authorize the internal command source.
 */
export class PostgresPlayerInventoryStore {
  constructor(private readonly pool: Pool) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
  }

  async grant(input: InventoryGrantCommand): Promise<InventoryMutationResult> {
    validateCommon(input);
    if (typeof input.accountId !== "string" || !ACCOUNT_ID.test(input.accountId) ||
        typeof input.cosmeticId !== "string" || !COSMETIC_ID.test(input.cosmeticId) ||
        !GRANT_ORIGINS.has(input.origin)) {
      throw new TypeError("Invalid player inventory grant.");
    }
    const actorId = input.actorId ?? null;
    const itemInstanceId = randomUUID();
    const payload = {
      accountId: input.accountId,
      cosmeticId: input.cosmeticId,
      origin: input.origin,
      actorKind: input.actorKind,
      actorId,
      reasonCode: input.reasonCode,
    };
    const client = await this.pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query("BEGIN");
      const operation = await beginOperation(client, {
        idempotencyKey: input.idempotencyKey,
        operationType: "grant",
        payload,
        itemInstanceId,
        actorKind: input.actorKind,
        actorId,
        reasonCode: input.reasonCode,
      });
      if (operation === "replayed") {
        const existing = await findReplay(client, input.idempotencyKey, "grant", payload);
        if (!existing || !existing.matches) throw new Error("Inventory grant replay record changed.");
        await client.query("COMMIT");
        return { status: "replayed", itemInstanceId: existing.itemInstanceId };
      }
      if (operation === "conflict") {
        await client.query("ROLLBACK");
        return { status: "conflict" };
      }

      const definition = await client.query<{ is_active: boolean }>(
        "SELECT psz_inventory_lock_active_cosmetic_definition($1) AS is_active",
        [input.cosmeticId],
      );
      if (definition.rows[0]?.is_active !== true) {
        await client.query("ROLLBACK");
        return { status: "inactive_definition" };
      }
      await client.query(
        "INSERT INTO player_inventory_items " +
        "(item_instance_id, account_id, cosmetic_id, origin, grant_idempotency_key) " +
        "VALUES ($1::uuid, $2, $3, $4, $5)",
        [itemInstanceId, input.accountId, input.cosmeticId, input.origin, input.idempotencyKey],
      );
      await client.query(
        "INSERT INTO player_inventory_events " +
        "(event_id, item_instance_id, account_id, event_type, actor_kind, actor_id, reason_code, idempotency_key, item_version, to_state) " +
        "VALUES ($1::uuid, $2::uuid, $3, 'granted', $4, $5, $6, $7, 1, 'available')",
        [randomUUID(), itemInstanceId, input.accountId, input.actorKind, actorId,
          input.reasonCode, input.idempotencyKey],
      );
      await client.query("COMMIT");
      return { status: "granted", itemInstanceId };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        // Never return a connection with an uncertain transaction state to the pool.
        releaseError = rollbackError instanceof Error
          ? rollbackError
          : new Error("Inventory transaction rollback failed.");
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }

  async revoke(input: InventoryRevokeCommand): Promise<InventoryMutationResult> {
    validateCommon(input);
    if (typeof input.itemInstanceId !== "string" || !UUID.test(input.itemInstanceId) ||
        typeof input.accountId !== "string" || !ACCOUNT_ID.test(input.accountId)) {
      throw new TypeError("Invalid player inventory revoke target.");
    }
    // PostgreSQL UUID values are canonicalized to lowercase; normalize before
    // constructing the immutable idempotency payload and issuing SQL.
    const itemInstanceId = input.itemInstanceId.toLowerCase();
    const actorId = input.actorId ?? null;
    const payload = {
      itemInstanceId: itemInstanceId,
      accountId: input.accountId,
      actorKind: input.actorKind,
      actorId,
      reasonCode: input.reasonCode,
    };
    const client = await this.pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query("BEGIN");
      const operation = await beginOperation(client, {
        idempotencyKey: input.idempotencyKey,
        operationType: "revoke",
        payload,
        itemInstanceId: itemInstanceId,
        actorKind: input.actorKind,
        actorId,
        reasonCode: input.reasonCode,
      });
      if (operation === "replayed") {
        const existing = await findReplay(client, input.idempotencyKey, "revoke", payload);
        if (!existing || !existing.matches) throw new Error("Inventory revoke replay record changed.");
        await client.query("COMMIT");
        return { status: "replayed", itemInstanceId: existing.itemInstanceId };
      }
      if (operation === "conflict") {
        await client.query("ROLLBACK");
        return { status: "conflict" };
      }

      const item = await client.query<{ state: string; ownership_authority: string; version: string }>(
        "SELECT state, ownership_authority, version FROM player_inventory_items " +
        "WHERE item_instance_id = $1::uuid AND account_id = $2 FOR UPDATE",
        [itemInstanceId, input.accountId],
      );
      const row = item.rows[0];
      if (!row) {
        await client.query("ROLLBACK");
        return { status: "not_found" };
      }
      if (row.ownership_authority !== "psz") {
        await client.query("ROLLBACK");
        return { status: "unsupported_authority" };
      }
      if (row.state !== "available" && row.state !== "locked") {
        await client.query("ROLLBACK");
        return { status: "invalid_state" };
      }
      const updated = await client.query(
        "UPDATE player_inventory_items SET state = 'revoked', version = version + 1, updated_at = clock_timestamp() " +
        "WHERE item_instance_id = $1::uuid AND account_id = $2 AND version = $3::bigint",
        [itemInstanceId, input.accountId, row.version],
      );
      if (updated.rowCount !== 1) throw new Error("Inventory item version changed while its row lock was held.");
      await client.query(
        "INSERT INTO player_inventory_events " +
        "(event_id, item_instance_id, account_id, event_type, actor_kind, actor_id, reason_code, idempotency_key, from_state, to_state, item_version) " +
        "VALUES ($1::uuid, $2::uuid, $3, 'revoked', $4, $5, $6, $7, $8, 'revoked', $9::bigint + 1)",
        [randomUUID(), itemInstanceId, input.accountId, input.actorKind, actorId,
          input.reasonCode, input.idempotencyKey, row.state, row.version],
      );
      await client.query("COMMIT");
      return { status: "revoked", itemInstanceId: itemInstanceId };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        // Never return a connection with an uncertain transaction state to the pool.
        releaseError = rollbackError instanceof Error
          ? rollbackError
          : new Error("Inventory transaction rollback failed.");
      }
      throw error;
    } finally {
      client.release(releaseError);
    }
  }
}
