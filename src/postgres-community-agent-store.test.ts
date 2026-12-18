import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const serverId = "10000000-0000-4000-8000-000000000001";
const credentialId = "20000000-0000-4000-8000-000000000002";
const generation = "30000000-0000-4000-8000-000000000003";
const nextGeneration = "50000000-0000-4000-8000-000000000005";
const commandId = "40000000-0000-4000-8000-000000000004";

test("an unacknowledged command is redelivered after its delivery lease expires", async () => {
  let status: "queued" | "delivered" = "queued";
  let leaseExpiresAt = 0;
  let deliveryAttempts = 0;
  let currentGeneration = generation;
  const command = {
    command_id: commandId,
    community_server_id: serverId,
    idempotency_key: "start-1",
    operation: "server.start",
    parameters: {},
    created_at: new Date("2026-12-18T00:00:00.000Z"),
    expires_at: new Date(Date.now() + 120_000),
  };

  const client = {
    async query(sql: string, values: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, " ");
      if (normalized === "BEGIN" || normalized === "COMMIT" || normalized === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.includes("SELECT server.process_generation")) {
        return {
          rows: [{ process_generation: currentGeneration, server_revoked_at: null, credential_revoked_at: null }],
          rowCount: 1,
        };
      }
      if (normalized.includes("UPDATE community_server_commands SET status = 'expired'")) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.includes("SELECT command_id, community_server_id, idempotency_key")) {
        assert.ok(normalized.includes("status = 'queued' OR (status = 'delivered' AND delivery_lease_expires_at <= clock_timestamp())"));
        const eligible = status === "queued" || (status === "delivered" && leaseExpiresAt <= Date.now());
        return { rows: eligible ? [command] : [], rowCount: eligible ? 1 : 0 };
      }
      if (normalized.includes("UPDATE community_server_commands SET status = 'delivered'")) {
        assert.ok(normalized.includes("delivery_lease_expires_at = clock_timestamp() + ($3::integer * INTERVAL '1 second')"));
        assert.ok(normalized.includes("delivery_attempts = delivery_attempts + 1"));
        const eligible = status === "queued" || (status === "delivered" && leaseExpiresAt <= Date.now());
        assert.equal(values[0], commandId);
        assert.equal(values[1], currentGeneration);
        assert.equal(values[2], 30);
        if (!eligible) return { rows: [], rowCount: 0 };
        status = "delivered";
        leaseExpiresAt = Date.now() + 30_000;
        deliveryAttempts += 1;
        return { rows: [], rowCount: 1 };
      }
      throw new Error("Unexpected SQL in fake PoolClient: " + normalized);
    },
    release() {},
  };
  const pool = {
    connect: async () => client,
    query: async () => ({ rows: [], rowCount: 0 }),
  } as unknown as Pool;
  const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(32) });
  const identity = { communityServerId: serverId, credentialId };

  const first = await store.pollCommand(identity, generation);
  assert.equal(first && typeof first === "object" ? first.commandId : null, commandId);
  assert.equal(deliveryAttempts, 1);

  const beforeLeaseExpiry = await store.pollCommand(identity, generation);
  assert.equal(beforeLeaseExpiry, null);
  assert.equal(deliveryAttempts, 1);

  currentGeneration = nextGeneration;
  const afterRestartBeforeLeaseExpiry = await store.pollCommand(identity, nextGeneration);
  assert.equal(afterRestartBeforeLeaseExpiry, null);
  assert.equal(deliveryAttempts, 1);

  leaseExpiresAt = 0;
  const redelivered = await store.pollCommand(identity, nextGeneration);
  assert.equal(redelivered && typeof redelivered === "object" ? redelivered.commandId : null, commandId);
  assert.equal(deliveryAttempts, 2);
});
