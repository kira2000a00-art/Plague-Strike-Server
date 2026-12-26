import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresAdmissionStore } from "./postgres-admission-store.js";
import { PostgresServiceRequestNonceStore } from "./postgres-service-request-nonce-store.js";
import type { ConsumeGrantCommand } from "./admission.js";

const databaseUrl = process.env.DATABASE_URL;

test(
  "PostgreSQL admission store enforces atomic one-time admission across concurrent clients",
  { skip: !databaseUrl },
  async (t) => {
    const schema = "psz_admission_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 10,
      options: "-c search_path=" + schema,
    });

    try {
      const migration = await readFile(
        new URL("../migrations/001_admission_store.sql", import.meta.url),
        "utf8",
      );
      await pool.query(migration);
      const reservationMigration = await readFile(
        new URL("../migrations/002_reservation_allocation_request.sql", import.meta.url),
        "utf8",
      );
      await pool.query(reservationMigration);
      const nonceMigration = await readFile(
        new URL("../migrations/003_service_request_nonces.sql", import.meta.url),
        "utf8",
      );
      await pool.query(nonceMigration);
      const allocationMigration = await readFile(
        new URL("../migrations/004_match_allocations.sql", import.meta.url),
        "utf8",
      );
      await pool.query(allocationMigration);
      const serverMigration = await readFile(
        new URL("../migrations/014_dedicated_server_registry.sql", import.meta.url),
        "utf8",
      );
      await pool.query(serverMigration);
      const processCredentialMigration = await readFile(
        new URL("../migrations/022_server_process_credentials.sql", import.meta.url),
        "utf8",
      );
      await pool.query(processCredentialMigration);
      const processGenerationMigration = await readFile(
        new URL("../migrations/023_bind_admission_to_server_process_generation.sql", import.meta.url),
        "utf8",
      );
      await pool.query(processGenerationMigration);
      const idempotencyMigration = await readFile(
        new URL("../migrations/015_idempotent_reservation_issuance.sql", import.meta.url),
        "utf8",
      );
      await pool.query(idempotencyMigration);
      const store = new PostgresAdmissionStore(pool);

      await t.test("service request nonce claims are atomic and become reusable only after expiry", async () => {
        const nonceStore = new PostgresServiceRequestNonceStore(pool);
        const expiry = Math.floor(Date.now() / 1000) + 120;
        const attempts = await Promise.all([
          nonceStore.claim("matchmaking-service", "integration-nonce-0000000001", expiry),
          nonceStore.claim("matchmaking-service", "integration-nonce-0000000001", expiry),
        ]);
        assert.equal(attempts.filter(Boolean).length, 1);
        assert.equal(attempts.filter((value) => !value).length, 1);

        await pool.query(
          "UPDATE service_request_nonces SET expires_at = clock_timestamp() - interval '1 second' " +
          "WHERE principal_id = $1 AND nonce = $2",
          ["matchmaking-service", "integration-nonce-0000000001"],
        );
        assert.equal(
          await nonceStore.claim("matchmaking-service", "integration-nonce-0000000001", expiry),
          true,
        );
      });
      const now = Math.floor(Date.now() / 1000);
      const reservationServerId = randomUUID();
      const concurrentServerId = randomUUID();
      const clearTokenServerId = randomUUID();
      const offlineServerId = randomUUID();
      const staleServerId = randomUUID();
      const staleGenerationServerId = randomUUID();
      for (const [index, serverInstanceId] of [reservationServerId, concurrentServerId, clearTokenServerId].entries()) {
        await pool.query(
          "INSERT INTO server_instances (server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash) " +
          "VALUES ($1, $2, 'europe', 'test-build', $3, 16, 'allocated', 1, clock_timestamp(), $4)",
          [serverInstanceId, "admission-test-server-" + index, 27015 + index, String(index + 1).padStart(64, "0")],
        );
      }
      await pool.query(
        "INSERT INTO server_instances (server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash) " +
        "VALUES ($1, $2, 'europe', 'test-build', 27020, 16, 'offline', 1, clock_timestamp(), $3), " +
        "($4, $5, 'europe', 'test-build', 27021, 16, 'allocated', 1, clock_timestamp() - INTERVAL '1 hour', $6)",
        [offlineServerId, "admission-offline-" + randomUUID(), "4".repeat(64),
          staleServerId, "admission-stale-" + randomUUID(), "5".repeat(64)],
      );
      await pool.query(
        "INSERT INTO server_instances (server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation) " +
        "VALUES ($1, $2, 'europe', 'test-build', 27022, 16, 'allocated', 1, clock_timestamp(), $3, 2)",
        [staleGenerationServerId, "admission-stale-generation-" + randomUUID(), "6".repeat(64)],
      );
      async function seedAllocation(allocationRequestId: string, accountId: string, matchId: string, serverInstanceId: string) {
        await pool.query(
          "INSERT INTO match_allocations (allocation_request_id, account_id, match_id, server_instance_id, expires_at) " +
          "VALUES ($1, $2, $3, $4, to_timestamp($5))",
          [allocationRequestId, accountId, matchId, serverInstanceId, now + 120],
        );
      }

      await t.test("reservation creation is protected by a unique allocation request ID", async () => {
        const command = {
          reservationId: "reservation-allocation-1",
          allocationRequestId: "allocator-request-1",
          accountId: "psz-account-allocation",
          matchId: "match-allocation",
          serverInstanceId: reservationServerId,
          serverProcessGeneration: 0,
          expiresAtSeconds: now + 120,
        };
        const fingerprint = "a".repeat(64);
        await seedAllocation(command.allocationRequestId, command.accountId, command.matchId, command.serverInstanceId);
        const first = await store.createOrGetReservation(command, fingerprint, "protected-grant-one");
        assert.deepEqual(first, { status: "created" });
        await pool.query(
          "UPDATE server_instances SET status = 'draining' WHERE server_instance_id = $1",
          [command.serverInstanceId],
        );
        const retry = await store.createOrGetReservation({
          ...command, reservationId: "reservation-allocation-retry",
        }, fingerprint, "protected-grant-two");
        assert.equal(retry.status, "reused");
        if (retry.status === "reused") {
          assert.equal(retry.reservationId, command.reservationId);
          assert.equal(retry.protectedGrantToken, "protected-grant-one");
        }
        assert.deepEqual(await store.createOrGetReservation({
          ...command, reservationId: "reservation-allocation-conflict",
        }, "b".repeat(64), "other-grant"), { status: "allocation_request_conflict" });
        const rows = await pool.query(
          "SELECT count(*)::int AS count FROM admission_reservations WHERE allocation_request_id = $1",
          [command.allocationRequestId],
        );
        assert.equal(rows.rows[0]?.count, 1);

        const newDrainingAllocation = {
          reservationId: "reservation-draining-new",
          allocationRequestId: "allocator-request-draining-new",
          accountId: "psz-account-draining-new",
          matchId: "match-draining-new",
          serverInstanceId: command.serverInstanceId,
          serverProcessGeneration: 0,
          expiresAtSeconds: now + 120,
        };
        await seedAllocation(
          newDrainingAllocation.allocationRequestId,
          newDrainingAllocation.accountId,
          newDrainingAllocation.matchId,
          newDrainingAllocation.serverInstanceId,
        );
        assert.deepEqual(
          await store.createOrGetReservation(newDrainingAllocation, "f".repeat(64), "new-grant-on-draining"),
          { status: "allocation_request_conflict" },
        );
        const rejectedRows = await pool.query(
          "SELECT count(*)::int AS count FROM admission_reservations WHERE allocation_request_id = $1",
          [newDrainingAllocation.allocationRequestId],
        );
        assert.equal(rejectedRows.rows[0]?.count, 0);
      });

      await t.test("reservation issuance recovers after COMMIT succeeds but the application wrapper loses the result", async () => {
        await pool.query(
          "UPDATE server_instances SET status = 'allocated', last_heartbeat_at = clock_timestamp() WHERE server_instance_id = $1",
          [reservationServerId],
        );
        const command = {
          reservationId: "reservation-commit-ack-loss",
          allocationRequestId: "allocator-request-commit-ack-loss",
          accountId: "psz-account-commit-ack-loss",
          matchId: "match-commit-ack-loss",
          serverInstanceId: reservationServerId,
          serverProcessGeneration: 0,
          expiresAtSeconds: Math.floor(Date.now() / 1000) + 120,
        };
        const fingerprint = "9".repeat(64);
        const grantToken = "protected-grant-commit-ack-loss";
        await seedAllocation(command.allocationRequestId, command.accountId, command.matchId, command.serverInstanceId);

        let loseCommitAcknowledgement = true;
        const wrappedPool = {
          connect: async () => {
            const client = await pool.connect();
            return new Proxy(client, {
              get(target, property) {
                if (property === "query") {
                  return async (...args: unknown[]) => {
                    const result = await target.query(args[0] as never, args[1] as never);
                    if (args[0] === "COMMIT" && loseCommitAcknowledgement) {
                      loseCommitAcknowledgement = false;
                      throw new Error("simulated application-level result loss after server commit");
                    }
                    return result;
                  };
                }
                if (property === "release") return target.release.bind(target);
                const value = Reflect.get(target, property, target);
                return typeof value === "function" ? value.bind(target) : value;
              },
            });
          },
        } as unknown as Pool;

        const uncertainStore = new PostgresAdmissionStore(wrappedPool);
        await assert.rejects(
          uncertainStore.createOrGetReservation(command, fingerprint, grantToken),
          /simulated application-level result loss after server commit/,
        );

        const persisted = await pool.query(
          "SELECT count(*)::int AS count FROM admission_reservations WHERE allocation_request_id = $1",
          [command.allocationRequestId],
        );
        assert.equal(persisted.rows[0]?.count, 1);

        const retry = await store.createOrGetReservation({
          ...command,
          reservationId: "reservation-commit-ack-loss-retry",
        }, fingerprint, "different-retry-token");
        assert.equal(retry.status, "reused");
        if (retry.status === "reused") {
          assert.equal(retry.reservationId, command.reservationId);
          assert.equal(retry.protectedGrantToken, grantToken);
        }
        const count = await pool.query(
          "SELECT count(*)::int AS count FROM admission_reservations WHERE allocation_request_id = $1",
          [command.allocationRequestId],
        );
        assert.equal(count.rows[0]?.count, 1);
      });

      await t.test("reservation expiry cannot exceed its allocation or already be in the past", async () => {
        const command = {
          reservationId: "reservation-expiry-bound",
          allocationRequestId: "allocator-request-expiry-bound",
          accountId: "psz-account-expiry-bound",
          matchId: "match-expiry-bound",
          serverInstanceId: clearTokenServerId,
          serverProcessGeneration: 0,
          expiresAtSeconds: now + 120,
        };
        await seedAllocation(command.allocationRequestId, command.accountId, command.matchId, command.serverInstanceId);
        assert.deepEqual(
          await store.createOrGetReservation({ ...command, expiresAtSeconds: now - 1 },
            "9".repeat(64), "past-envelope"),
          { status: "allocation_request_conflict" },
        );
        assert.deepEqual(
          await store.createOrGetReservation({ ...command, expiresAtSeconds: now + 121 },
            "8".repeat(64), "overlong-envelope"),
          { status: "allocation_request_conflict" },
        );
      });

      await t.test("reservation issuance fails closed for offline or stale servers", async () => {
        const offlineCommand = {
          reservationId: "reservation-offline-server",
          allocationRequestId: "allocator-request-offline",
          accountId: "psz-account-offline-server",
          matchId: "match-offline-server",
          serverInstanceId: offlineServerId,
          serverProcessGeneration: 0,
          expiresAtSeconds: now + 60,
        };
        await seedAllocation(offlineCommand.allocationRequestId, offlineCommand.accountId,
          offlineCommand.matchId, offlineCommand.serverInstanceId);
        assert.deepEqual(
          await store.createOrGetReservation(offlineCommand, "e".repeat(64), "offline-envelope"),
          { status: "allocation_request_conflict" },
        );

        const staleCommand = {
          reservationId: "reservation-stale-server",
          allocationRequestId: "allocator-request-stale",
          accountId: "psz-account-stale-server",
          matchId: "match-stale-server",
          serverInstanceId: staleServerId,
          serverProcessGeneration: 0,
          expiresAtSeconds: now + 60,
        };
        await seedAllocation(staleCommand.allocationRequestId, staleCommand.accountId,
          staleCommand.matchId, staleCommand.serverInstanceId);
        assert.deepEqual(
          await store.createOrGetReservation(staleCommand, "f".repeat(64), "stale-envelope"),
          { status: "allocation_request_conflict" },
        );
      });

      await t.test("concurrent retries recover one committed grant envelope", async () => {
        const command = {
          reservationId: "reservation-concurrent-1",
          allocationRequestId: "allocator-request-concurrent-1",
          accountId: "psz-account-concurrent",
          matchId: "match-concurrent",
          serverInstanceId: concurrentServerId,
          serverProcessGeneration: 0,
          expiresAtSeconds: now + 120,
        };
        await seedAllocation(command.allocationRequestId, command.accountId, command.matchId, command.serverInstanceId);
        const attempts = await Promise.all([
          store.createOrGetReservation(command, "c".repeat(64), "first-protected-envelope"),
          store.createOrGetReservation({
            ...command, reservationId: "reservation-concurrent-2",
          }, "c".repeat(64), "second-protected-envelope"),
        ]);
        assert.equal(attempts.filter(x => x.status === "created").length, 1);
        assert.equal(attempts.filter(x => x.status === "reused").length, 1);
        const winnerIndex = attempts.findIndex(x => x.status === "created");
        const expectedReservationId = winnerIndex === 0
          ? "reservation-concurrent-1" : "reservation-concurrent-2";
        const expectedEnvelope = winnerIndex === 0
          ? "first-protected-envelope" : "second-protected-envelope";
        const reused = attempts.find(x => x.status === "reused");
        assert.equal(reused?.status, "reused");
        if (reused?.status === "reused") {
          assert.equal(reused.reservationId, expectedReservationId);
          assert.equal(reused.protectedGrantToken, expectedEnvelope);
        }
      });
      await t.test("consumption erases the encrypted response token", async () => {
        const command = {
          reservationId: "reservation-clear-token",
          allocationRequestId: "allocator-request-clear-token",
          accountId: "psz-account-clear",
          matchId: "match-clear",
          serverInstanceId: clearTokenServerId,
          serverProcessGeneration: 0,
          expiresAtSeconds: now + 120,
        };
        await seedAllocation(command.allocationRequestId, command.accountId, command.matchId, command.serverInstanceId);
        assert.deepEqual(
          await store.createOrGetReservation(command, "d".repeat(64), "encrypted-envelope"),
          { status: "created" },
        );
        const consumed = await store.consumeGrant({
          grantId: "jti-clear-token",
          accountId: command.accountId,
          matchId: command.matchId,
          serverInstanceId: command.serverInstanceId,
          serverProcessGeneration: command.serverProcessGeneration,
          reservationId: command.reservationId,
          grantExpiresAtSeconds: now + 90,
          nowSeconds: now,
        });
        assert.deepEqual(consumed, { status: "consumed" });
        const row = await pool.query(
          "SELECT protected_grant_token FROM admission_reservations WHERE reservation_id = $1",
          [command.reservationId],
        );
        assert.equal(row.rows[0]?.protected_grant_token, null);
      });
      const base: ConsumeGrantCommand = {
        grantId: "jti-concurrent-001",
        accountId: "psz-account-1",
        matchId: "match-1",
        serverInstanceId: reservationServerId,
        serverProcessGeneration: 0,
        reservationId: "reservation-1",
        grantExpiresAtSeconds: now + 60,
        nowSeconds: now,
      };

      await pool.query(
        "INSERT INTO admission_reservations " +
        "(reservation_id, account_id, match_id, server_instance_id, expires_at) " +
        "VALUES ($1, $2, $3, $4, to_timestamp($5))",
        [base.reservationId, base.accountId, base.matchId, base.serverInstanceId, now + 120],
      );
      await seedAllocation("allocator-request-base", base.accountId, base.matchId, base.serverInstanceId);

      await t.test("process generation is rechecked atomically during grant consumption", async () => {
        const reservationId = "reservation-stale-process-generation";
        await pool.query(
          "INSERT INTO admission_reservations (reservation_id, account_id, match_id, server_instance_id, server_process_generation, expires_at) " +
          "VALUES ($1, $2, $3, $4, 1, to_timestamp($5))",
          [reservationId, "psz-account-stale-generation", "match-stale-generation", staleGenerationServerId, now + 120],
        );
        await pool.query(
          "INSERT INTO match_allocations " +
          "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, expires_at) " +
          "VALUES ($1, $2, $3, $4, 1, to_timestamp($5))",
          ["allocator-stale-generation", "psz-account-stale-generation", "match-stale-generation", staleGenerationServerId, now + 120],
        );
        const command: ConsumeGrantCommand = {
          grantId: "jti-stale-process-generation",
          accountId: "psz-account-stale-generation",
          matchId: "match-stale-generation",
          serverInstanceId: staleGenerationServerId,
          serverProcessGeneration: 1,
          reservationId,
          grantExpiresAtSeconds: now + 90,
          nowSeconds: now,
        };
        assert.deepEqual(await store.consumeGrant(command), { status: "stale_process" });
        const stillReserved = await pool.query(
          "SELECT status FROM admission_reservations WHERE reservation_id = $1",
          [reservationId],
        );
        assert.equal(stillReserved.rows[0]?.status, "reserved");

        await pool.query(
          "UPDATE server_instances SET process_generation = 1 WHERE server_instance_id = $1",
          [staleGenerationServerId],
        );
        assert.deepEqual(await store.consumeGrant(command), { status: "consumed" });
      });

      await t.test("two simultaneous attempts yield exactly one admission", async () => {
        const outcomes = await Promise.all([store.consumeGrant(base), store.consumeGrant(base)]);
        assert.equal(outcomes.filter((x) => x.status === "consumed").length, 1);
        assert.equal(outcomes.filter((x) => x.status === "already_consumed").length, 1);
        const rows = await pool.query(
          "SELECT status FROM admission_reservations WHERE reservation_id = $1",
          [base.reservationId],
        );
        assert.equal(rows.rows[0]?.status, "consumed");
        const grants = await pool.query(
          "SELECT count(*)::int AS count FROM consumed_admission_grants WHERE jti = $1",
          [base.grantId],
        );
        assert.equal(grants.rows[0]?.count, 1);
      });

      await t.test("a jti replay against a different reservation rolls back that reservation", async () => {
        const second = { ...base, reservationId: "reservation-2" };
        await pool.query(
          "INSERT INTO admission_reservations " +
          "(reservation_id, account_id, match_id, server_instance_id, expires_at) " +
          "VALUES ($1, $2, $3, $4, to_timestamp($5))",
          [second.reservationId, second.accountId, second.matchId, second.serverInstanceId, now + 120],
        );
        assert.deepEqual(await store.consumeGrant(second), { status: "already_consumed" });
        const row = await pool.query(
          "SELECT status FROM admission_reservations WHERE reservation_id = $1",
          [second.reservationId],
        );
        assert.equal(row.rows[0]?.status, "reserved");
      });

      await t.test("identity mismatch does not consume a reservation", async () => {
        const command = {
          ...base,
          grantId: "jti-mismatch",
          reservationId: "reservation-3",
          accountId: "wrong-account",
        };
        await pool.query(
          "INSERT INTO admission_reservations " +
          "(reservation_id, account_id, match_id, server_instance_id, expires_at) " +
          "VALUES ($1, $2, $3, $4, to_timestamp($5))",
          ["reservation-3", base.accountId, base.matchId, base.serverInstanceId, now + 120],
        );
        assert.deepEqual(await store.consumeGrant(command), { status: "reservation_mismatch" });
        const row = await pool.query(
          "SELECT status FROM admission_reservations WHERE reservation_id = $1",
          ["reservation-3"],
        );
        assert.equal(row.rows[0]?.status, "reserved");
      });

      await t.test("an expired allocation cannot consume a still-live admission reservation", async () => {
        const reservationId = "reservation-expired-allocation";
        const accountId = "psz-account-expired-allocation";
        const matchId = "match-expired-allocation";
        await pool.query(
          "INSERT INTO admission_reservations " +
          "(reservation_id, account_id, match_id, server_instance_id, expires_at) " +
          "VALUES ($1, $2, $3, $4, to_timestamp($5))",
          [reservationId, accountId, matchId, reservationServerId, now + 120],
        );
        await pool.query(
          "INSERT INTO match_allocations " +
          "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
          "VALUES ($1, $2, $3, $4, 0, 'expired', to_timestamp($5))",
          ["allocator-expired-allocation", accountId, matchId, reservationServerId, now - 1],
        );
        assert.deepEqual(await store.consumeGrant({
          ...base,
          grantId: "jti-expired-allocation",
          accountId,
          matchId,
          reservationId,
        }), { status: "reservation_mismatch" });
        const row = await pool.query(
          "SELECT status FROM admission_reservations WHERE reservation_id = $1",
          [reservationId],
        );
        assert.equal(row.rows[0]?.status, "reserved");
      });

      await t.test("a live reservation cannot be consumed by an offline or stale server", async () => {
        const cases = [
          {
            name: "offline",
            serverInstanceId: offlineServerId,
            accountId: "psz-account-consume-offline",
            matchId: "match-consume-offline",
            reservationId: "reservation-consume-offline",
            allocationRequestId: "allocator-consume-offline",
          },
          {
            name: "stale-heartbeat",
            serverInstanceId: staleServerId,
            accountId: "psz-account-consume-stale",
            matchId: "match-consume-stale",
            reservationId: "reservation-consume-stale",
            allocationRequestId: "allocator-consume-stale",
          },
        ] as const;
        for (const item of cases) {
          await pool.query(
            "INSERT INTO admission_reservations " +
            "(reservation_id, account_id, match_id, server_instance_id, expires_at) " +
            "VALUES ($1, $2, $3, $4, to_timestamp($5))",
            [item.reservationId, item.accountId, item.matchId, item.serverInstanceId, now + 120],
          );
          await seedAllocation(item.allocationRequestId, item.accountId, item.matchId, item.serverInstanceId);
          assert.deepEqual(await store.consumeGrant({
            ...base,
            grantId: "jti-consume-" + item.name,
            accountId: item.accountId,
            matchId: item.matchId,
            serverInstanceId: item.serverInstanceId,
            reservationId: item.reservationId,
          }), { status: "reservation_mismatch" });
          const reservation = await pool.query(
            "SELECT status FROM admission_reservations WHERE reservation_id = $1",
            [item.reservationId],
          );
          assert.equal(reservation.rows[0]?.status, "reserved");
        }
      });

      await t.test("expired reservation is rejected", async () => {
        await pool.query(
          "INSERT INTO admission_reservations " +
          "(reservation_id, account_id, match_id, server_instance_id, expires_at) " +
          "VALUES ($1, $2, $3, $4, to_timestamp($5))",
          ["reservation-expired", base.accountId, base.matchId, base.serverInstanceId, now - 10],
        );
        assert.deepEqual(await store.consumeGrant({
          ...base,
          grantId: "jti-expired",
          reservationId: "reservation-expired",
        }), { status: "reservation_expired" });
      });
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);

test("admission grant consumption discards its client when rollback fails", async () => {
  const operationError = new Error("simulated admission query failure");
  const rollbackError = new Error("simulated rollback failure");
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql.includes("FROM server_instances WHERE server_instance_id::text = $1 FOR UPDATE")) throw operationError;
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL in admission test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresAdmissionStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.consumeGrant({
    grantId: "fault-grant", reservationId: "fault-reservation", accountId: "fault-account",
    matchId: randomUUID(), serverInstanceId: randomUUID(), serverProcessGeneration: 1,
    grantExpiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
  } as ConsumeGrantCommand), error => error === operationError);
  assert.equal(releasedWith, rollbackError);
});

test("admission grant consumption normally releases its client after rollback", async () => {
  const operationError = new Error("simulated admission query failure");
  let releaseCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql.includes("FROM server_instances WHERE server_instance_id::text = $1 FOR UPDATE")) throw operationError;
      if (sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      throw new Error("Unexpected SQL in admission test: " + sql);
    },
    release: (error?: Error) => { releaseCalls += 1; releasedWith = error; },
  };
  const store = new PostgresAdmissionStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.consumeGrant({
    grantId: "fault-grant", reservationId: "fault-reservation", accountId: "fault-account",
    matchId: randomUUID(), serverInstanceId: randomUUID(), serverProcessGeneration: 1,
    grantExpiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
  } as ConsumeGrantCommand), error => error === operationError);
  assert.equal(releaseCalls, 1);
  assert.equal(releasedWith, undefined);
});

test("admission stale-process early-return rollback is retried before client reuse", async () => {
  const rollbackError = new Error("first admission rollback attempt failed");
  let rollbackCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql.includes("FROM server_instances WHERE server_instance_id::text = $1 FOR UPDATE")) {
        return { rows: [{ process_generation: "2", status: "allocated" }], rowCount: 1 };
      }
      if (sql === "ROLLBACK") {
        rollbackCalls += 1;
        if (rollbackCalls === 1) throw rollbackError;
        return { rows: [], rowCount: 0 };
      }
      throw new Error("Unexpected SQL in admission early-return test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresAdmissionStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.consumeGrant({
    grantId: "early-return-grant", reservationId: "early-return-reservation", accountId: "early-return-account",
    matchId: randomUUID(), serverInstanceId: randomUUID(), serverProcessGeneration: 1,
    grantExpiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
  } as ConsumeGrantCommand), error => error === rollbackError);
  assert.equal(rollbackCalls, 2);
  assert.equal(releasedWith, undefined);
});


test("reservation creation early-return rollback failure is retried before client reuse", async () => {
  const rollbackError = new Error("first reservation rollback attempt failed");
  let rollbackCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") return { rows: [], rowCount: 0 };
      if (sql.startsWith("SELECT status, process_generation")) return { rows: [], rowCount: 0 };
      if (sql === "ROLLBACK") {
        rollbackCalls += 1;
        if (rollbackCalls === 1) throw rollbackError;
        return { rows: [], rowCount: 0 };
      }
      throw new Error("Unexpected SQL in reservation early-return test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresAdmissionStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.createOrGetReservation({
    reservationId: randomUUID(), allocationRequestId: randomUUID(), accountId: "early-reservation-account",
    matchId: randomUUID(), serverInstanceId: randomUUID(), serverProcessGeneration: 1,
    expiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
  }, "a".repeat(64), "protected-token"), error => error === rollbackError);
  assert.equal(rollbackCalls, 2);
  assert.equal(releasedWith, undefined);
});

test("admission store rolls back when BEGIN outcome is uncertain", async () => {
  const beginError = new Error("simulated lost BEGIN response");
  let rollbackCalls = 0;
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") throw beginError;
      if (sql === "ROLLBACK") { rollbackCalls += 1; return { rows: [], rowCount: 0 }; }
      throw new Error("Unexpected SQL in BEGIN failure test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresAdmissionStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.consumeGrant({
    grantId: "begin-failure-grant", reservationId: "begin-failure-reservation",
    accountId: "begin-failure-account", matchId: randomUUID(), serverInstanceId: randomUUID(),
    serverProcessGeneration: 1, grantExpiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
  } as ConsumeGrantCommand), error => error === beginError);
  assert.equal(rollbackCalls, 1);
  assert.equal(releasedWith, undefined);
});

test("admission store destroys client when BEGIN and cleanup ROLLBACK both fail", async () => {
  const beginError = new Error("simulated lost BEGIN response");
  const rollbackError = new Error("simulated cleanup rollback failure");
  let releasedWith: Error | undefined;
  const client = {
    query: async (sql: string) => {
      if (sql === "BEGIN") throw beginError;
      if (sql === "ROLLBACK") throw rollbackError;
      throw new Error("Unexpected SQL in BEGIN cleanup test: " + sql);
    },
    release: (error?: Error) => { releasedWith = error; },
  };
  const store = new PostgresAdmissionStore({ connect: async () => client } as unknown as Pool);
  await assert.rejects(store.consumeGrant({
    grantId: "begin-failure-grant-2", reservationId: "begin-failure-reservation-2",
    accountId: "begin-failure-account-2", matchId: randomUUID(), serverInstanceId: randomUUID(),
    serverProcessGeneration: 1, grantExpiresAtSeconds: Math.floor(Date.now() / 1000) + 60,
  } as ConsumeGrantCommand), error => error === beginError);
  assert.equal(releasedWith, rollbackError);
});
