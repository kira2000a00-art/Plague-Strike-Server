import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import net, { type AddressInfo, type Socket } from "node:net";
import { Pool } from "pg";
import test from "node:test";
import { PostgresAdmissionStore } from "./postgres-admission-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("admission reservation recovers when TCP drops after PostgreSQL confirms COMMIT", { skip: !databaseUrl }, async () => {
  const parsedDatabaseUrl = new URL(databaseUrl!);
  const databaseHost = parsedDatabaseUrl.hostname;
  const databasePort = Number(parsedDatabaseUrl.port || 5432);
  const schema = "psz_tcp_commit_ack_" + randomUUID().replaceAll("-", "");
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
    let sawCommitComplete = false;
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
          if (commandTag === "COMMIT") sawCommitComplete = true;
        }

        if (type === 0x5a && sawCommitComplete) {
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
  // The proxy intentionally resets this connection after COMMIT. node-postgres
  // may surface the resulting idle-client socket error through the Pool emitter.
  // Observe it so the expected fault-injection does not become an uncaught error.
  proxiedPool.on("error", () => {});
  // Checked-out pg clients emit socket errors on the Client itself; Pool's
  // error event only covers idle clients. Keep the injected reset observable
  // by the in-flight query without letting EventEmitter treat it as uncaught.
  proxiedPool.on("connect", client => client.on("error", () => {}));

  try {
    for (const name of [
      "001_admission_store.sql",
      "002_reservation_allocation_request.sql",
      "003_service_request_nonces.sql",
      "004_match_allocations.sql",
      "014_dedicated_server_registry.sql",
      "022_server_process_credentials.sql",
      "023_bind_admission_to_server_process_generation.sql",
      "015_idempotent_reservation_issuance.sql",
    ]) {
      await directPool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const serverInstanceId = randomUUID();
    const allocationRequestId = randomUUID();
    const accountId = "tcp-commit-account-" + randomUUID();
    const matchId = "tcp-commit-match-" + randomUUID();
    const reservationId = randomUUID();
    const now = Math.floor(Date.now() / 1000);
    const expiresAtSeconds = now + 180;

    await directPool.query(
      "INSERT INTO server_instances (server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash) " +
      "VALUES ($1, $2, 'europe', 'tcp-test-build', 27111, 16, 'allocated', 1, clock_timestamp(), $3)",
      [serverInstanceId, "tcp-test-provider-" + randomUUID(), "a".repeat(64)],
    );
    await directPool.query(
      "INSERT INTO match_allocations (allocation_request_id, account_id, match_id, server_instance_id, expires_at) " +
      "VALUES ($1, $2, $3, $4, to_timestamp($5))",
      [allocationRequestId, accountId, matchId, serverInstanceId, expiresAtSeconds],
    );

    const command = {
      reservationId,
      allocationRequestId,
      accountId,
      matchId,
      serverInstanceId,
      serverProcessGeneration: 0,
      expiresAtSeconds,
    };
    const fingerprint = "b".repeat(64);
    const protectedGrantToken = "tcp-protected-grant-envelope";

    const uncertainStore = new PostgresAdmissionStore(proxiedPool);
    await assert.rejects(
      uncertainStore.createOrGetReservation(command, fingerprint, protectedGrantToken),
      error => error instanceof Error,
      "the client must receive a connection error after the server commits",
    );
    await Promise.race([
      dropped,
      new Promise<never>((_, reject) => setTimeout(
        () => reject(new Error("TCP proxy did not observe PostgreSQL COMMIT within 5 seconds.")),
        5_000,
      )),
    ]);
    assert.equal(dropCount, 1, "the proxy must cut exactly one connection after COMMIT");

    const persisted = await directPool.query(
      "SELECT count(*)::int AS count FROM admission_reservations WHERE allocation_request_id = $1",
      [allocationRequestId],
    );
    assert.equal(persisted.rows[0]?.count, 1, "the reservation must already be committed");

    const retry = await new PostgresAdmissionStore(directPool).createOrGetReservation(
      { ...command, reservationId: randomUUID() },
      fingerprint,
      "different-retry-envelope",
    );
    assert.equal(retry.status, "reused");
    if (retry.status === "reused") {
      assert.equal(retry.reservationId, reservationId);
      assert.equal(retry.protectedGrantToken, protectedGrantToken);
    }

    const finalCount = await directPool.query(
      "SELECT count(*)::int AS count FROM admission_reservations WHERE allocation_request_id = $1",
      [allocationRequestId],
    );
    assert.equal(finalCount.rows[0]?.count, 1, "retry must not create a duplicate reservation");
  } finally {
    await proxiedPool.end();
    await new Promise<void>(resolve => proxy.close(() => resolve()));
    await directPool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
