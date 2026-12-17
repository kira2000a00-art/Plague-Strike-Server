import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresProviderProvisioningStore } from "./postgres-provider-provisioning-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL provisioning intent recovers after a successful INSERT result is lost at the application wrapper", { skip: !databaseUrl }, async () => {
  const schema = "psz_provider_commit_ack_test_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '" ');
  const pool = new Pool({ connectionString: databaseUrl, max: 2, options: "-c search_path=" + schema });
  try {
    for (const name of [
      "014_dedicated_server_registry.sql",
      "024_idempotent_server_registration.sql",
      "025_server_registration_outbox.sql",
      "026_provider_provisioning_operations.sql",
      "038_provider_provisioning_resource_outcome.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const idempotencyKey = randomUUID();
    const spec = {
      region: "europe" as const,
      buildId: "psz-0.1.0",
      gamePort: 27015,
      maxPlayers: 10,
      machineType: "trusted-small",
      imageId: "trusted-image",
    };
    let loseAcknowledgement = true;
    const uncertainPool = new Proxy(pool, {
      get(target, property) {
        if (property === "query") {
          return async (...args: unknown[]) => {
            const result = await target.query(args[0] as never, args[1] as never);
            if (typeof args[0] === "string" &&
                args[0].startsWith("INSERT INTO provider_provisioning_operations") && loseAcknowledgement) {
              loseAcknowledgement = false;
              throw new Error("simulated application-level provisioning INSERT result loss");
            }
            return result;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Pool;

    const uncertainStore = new PostgresProviderProvisioningStore(uncertainPool);
    await assert.rejects(
      uncertainStore.createIntent({ idempotencyKey, spec }),
      /simulated application-level provisioning INSERT result loss/,
    );

    const store = new PostgresProviderProvisioningStore(pool);
    const retry = await store.createIntent({ idempotencyKey, spec });
    assert.equal(retry.status, "existing");
    if (retry.status === "existing") {
      assert.equal(retry.intent.idempotencyKey, idempotencyKey);
      assert.deepEqual(retry.intent.spec, spec);
    }
    const rows = await pool.query(
      "SELECT count(*)::int AS count FROM provider_provisioning_operations WHERE idempotency_key = $1::uuid",
      [idempotencyKey],
    );
    assert.equal(rows.rows[0]?.count, 1);
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});

test("provider provisioning manual retry discards its client when rollback fails", async () => {
  const operationError = new Error("simulated provisioning audit query failure");
  const rollbackError = new Error("simulated rollback failure");
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT status, failure_attempts")) throw operationError;
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL in provider provisioning test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresProviderProvisioningStore({ connect: async () => client } as unknown as Pool);

  await assert.rejects(store.retryDeadLetter(randomUUID(), "operator:fault-test"),
    error => error === operationError);
  assert.equal(releasedWith, rollbackError);
});

test("provider provisioning manual retry normally releases its client after rollback", async () => {
  const operationError = new Error("simulated provisioning audit query failure");
  let releaseCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT status, failure_attempts")) throw operationError;
      if (sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      throw new Error("Unexpected SQL in provider provisioning test: " + sql);
    },
    release: (error?: Error) => { releaseCalls += 1; releasedWith = error; },
  };
  const store = new PostgresProviderProvisioningStore({ connect: async () => client } as unknown as Pool);

  await assert.rejects(store.retryDeadLetter(randomUUID(), "operator:fault-test"),
    error => error === operationError);
  assert.equal(releaseCalls, 1);
  assert.equal(releasedWith, undefined);
});
