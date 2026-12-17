import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import net, { type AddressInfo, type Socket } from "node:net";
import { Pool } from "pg";
import test from "node:test";
import { PostgresProviderProvisioningStore } from "./postgres-provider-provisioning-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("provider provisioning intent recovers when TCP drops after PostgreSQL commits INSERT", { skip: !databaseUrl }, async () => {
  const parsedDatabaseUrl = new URL(databaseUrl!);
  const databaseHost = parsedDatabaseUrl.hostname;
  const databasePort = Number(parsedDatabaseUrl.port || 5432);
  const schema = "psz_provider_tcp_ack_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');

  const directPool = new Pool({
    connectionString: databaseUrl,
    max: 3,
    options: "-c search_path=" + schema,
  });

  let resolveDropped!: () => void;
  const dropped = new Promise<void>(resolve => { resolveDropped = resolve; });
  let dropCount = 0;
  const proxy = net.createServer((client: Socket) => {
    const upstream = net.createConnection({ host: databaseHost, port: databasePort });
    let backendBuffer = Buffer.alloc(0);
    let sawInsertComplete = false;
    let droppedThisConnection = false;

    client.on("data", chunk => {
      if (!upstream.destroyed) upstream.write(chunk);
    });
    upstream.on("data", chunk => {
      backendBuffer = Buffer.concat([backendBuffer, chunk]);
      const forward: Buffer[] = [];
      let offset = 0;

      while (backendBuffer.length - offset >= 5) {
        const frameLength = backendBuffer.readInt32BE(offset + 1);
        if (frameLength < 4 || frameLength > 16 * 1024 * 1024) {
          client.destroy(new Error("Invalid PostgreSQL backend frame length."));
          upstream.destroy();
          return;
        }
        const totalLength = frameLength + 1;
        if (backendBuffer.length - offset < totalLength) break;

        const frame = backendBuffer.subarray(offset, offset + totalLength);
        const type = frame[0];
        if (type === 0x43) {
          const commandTag = frame.subarray(5, totalLength - 1).toString("utf8");
          if (commandTag.startsWith("INSERT 0 ")) sawInsertComplete = true;
        }

        // In autocommit mode PostgreSQL sends ReadyForQuery only after the
        // statement's implicit transaction has completed. Drop before forwarding
        // that acknowledgement to reproduce an ambiguous client-side result.
        if (type === 0x5a && sawInsertComplete) {
          if (forward.length > 0 && !client.destroyed) client.write(Buffer.concat(forward));
          droppedThisConnection = true;
          dropCount += 1;
          client.destroy();
          upstream.destroy();
          resolveDropped();
          return;
        }

        forward.push(frame);
        offset += totalLength;
      }

      if (forward.length > 0 && !client.destroyed) client.write(Buffer.concat(forward));
      backendBuffer = backendBuffer.subarray(offset);
    });

    upstream.on("error", error => {
      if (!droppedThisConnection && !client.destroyed) client.destroy(error);
    });
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  const address = proxy.address() as AddressInfo;
  const proxiedDatabaseUrl = new URL(databaseUrl!);
  proxiedDatabaseUrl.hostname = "127.0.0.1";
  proxiedDatabaseUrl.port = String(address.port);
  const proxiedPool = new Pool({
    connectionString: proxiedDatabaseUrl.toString(),
    max: 1,
    options: "-c search_path=" + schema,
  });
  // This test deliberately resets the checked-out client after PostgreSQL has
  // committed the autocommit statement; observe the injected socket error.
  proxiedPool.on("error", () => {});
  proxiedPool.on("connect", client => client.on("error", () => {}));

  try {
    for (const name of [
      "014_dedicated_server_registry.sql",
      "024_idempotent_server_registration.sql",
      "025_server_registration_outbox.sql",
      "026_provider_provisioning_operations.sql",
      "038_provider_provisioning_resource_outcome.sql",
    ]) {
      await directPool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const idempotencyKey = randomUUID();
    const spec = {
      region: "europe" as const,
      buildId: "psz-tcp-ack-test",
      gamePort: 27015,
      maxPlayers: 10,
      machineType: "trusted-small",
      imageId: "trusted-image",
    };

    const uncertainStore = new PostgresProviderProvisioningStore(proxiedPool);
    await assert.rejects(
      uncertainStore.createIntent({ idempotencyKey, spec }),
      error => error instanceof Error,
      "the client must receive a connection error after PostgreSQL commits the INSERT",
    );
    await Promise.race([
      dropped,
      new Promise<never>((_, reject) => setTimeout(
        () => reject(new Error("TCP proxy did not observe the committed INSERT within 5 seconds.")),
        5_000,
      )),
    ]);
    assert.equal(dropCount, 1, "the proxy must cut exactly one connection after the INSERT");

    const persisted = await directPool.query(
      "SELECT count(*)::int AS count FROM provider_provisioning_operations WHERE idempotency_key = $1::uuid",
      [idempotencyKey],
    );
    assert.equal(persisted.rows[0]?.count, 1, "the provisioning intent must already be committed");

    const retry = await new PostgresProviderProvisioningStore(directPool).createIntent({
      idempotencyKey,
      spec,
    });
    assert.equal(retry.status, "existing");
    if (retry.status === "existing") {
      assert.equal(retry.intent.idempotencyKey, idempotencyKey);
      assert.deepEqual(retry.intent.spec, spec);
    }

    const finalCount = await directPool.query(
      "SELECT count(*)::int AS count FROM provider_provisioning_operations WHERE idempotency_key = $1::uuid",
      [idempotencyKey],
    );
    assert.equal(finalCount.rows[0]?.count, 1, "retry must not create a duplicate provisioning intent");
  } finally {
    await proxiedPool.end();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
    await directPool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
