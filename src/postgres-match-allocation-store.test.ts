import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";

const databaseUrl = process.env.DATABASE_URL;

test(
  "PostgreSQL match allocation store only returns active server-side allocations",
  { skip: !databaseUrl },
  async (t) => {
    const schema = "psz_allocation_test_" + randomUUID().replaceAll("-", "");
    const admin = new Pool({ connectionString: databaseUrl, max: 2 });
    await admin.query('CREATE SCHEMA "' + schema + '"');
    const pool = new Pool({
      connectionString: databaseUrl,
      max: 4,
      options: "-c search_path=" + schema,
    });

    try {
      const admissionMigration = await readFile(
        new URL("../migrations/001_admission_store.sql", import.meta.url),
        "utf8",
      );
      await pool.query(admissionMigration);
      const migration = await readFile(
        new URL("../migrations/004_match_allocations.sql", import.meta.url),
        "utf8",
      );
      await pool.query(migration);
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
      const store = new PostgresMatchAllocationStore(pool, 30);
      const now = Math.floor(Date.now() / 1000);
      const serverIds = Array.from({ length: 13 }, () => randomUUID());
      let serverSeed = 0;
      async function seedServer(
        serverInstanceId: string,
        status = "ready",
        heartbeatAgeSeconds = 0,
        buildId = "test-build",
        maxPlayers = 16,
      ) {
        serverSeed += 1;
        await pool.query(
          "INSERT INTO server_instances " +
          "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, status, " +
          "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation) " +
          "VALUES ($1, $2, 'europe', $3, 7777, $4, $5, 0, " +
          "clock_timestamp() - ($6 * INTERVAL '1 second'), $7, 1)",
          [serverInstanceId, "provider-server-" + serverSeed, buildId, maxPlayers, status,
            heartbeatAgeSeconds, String(serverSeed).padStart(64, "0")],
        );
      }
      await Promise.all(serverIds.slice(0, 10).map(id => seedServer(id)));
      await seedServer(serverIds[10]!, "ready", 0, "batch-build", 8);
      await seedServer(serverIds[11]!, "ready", 0, "single-build", 4);
      await seedServer(serverIds[12]!, "ready", 0, "guard-build", 4);
      await pool.query(
        "CREATE TABLE matchmaking_matches (" +
        "match_id UUID PRIMARY KEY, server_instance_id UUID, status TEXT NOT NULL, " +
        "lease_token UUID, locked_until TIMESTAMPTZ, allocation_expires_at TIMESTAMPTZ)",
      );
      const leaseTokens = new Map<string, string>();
      async function allocateMatch(command: {
        matchId: string;
        region: "europe" | "north_america" | "south_america" | "asia" | "oceania" | "middle_east" | "africa";
        buildId: string;
        accountIds: string[];
        allocationRequestIds: string[];
        expiresAtSeconds: number;
      }) {
        let leaseToken = leaseTokens.get(command.matchId);
        if (!leaseToken) {
          leaseToken = randomUUID();
          leaseTokens.set(command.matchId, leaseToken);
          await pool.query(
            "INSERT INTO matchmaking_matches (match_id, status, lease_token, locked_until, allocation_expires_at) " +
            "VALUES ($1::uuid, 'allocation_pending', $2::uuid, clock_timestamp() + interval '60 seconds', to_timestamp($3))",
            [command.matchId, leaseToken, command.expiresAtSeconds],
          );
        }
        return store.allocateMatch({ ...command, leaseToken });
      }

      await t.test("creates and resolves a trusted allocation", async () => {
        const command = {
          allocationRequestId: "allocation-request-1",
          accountId: "psz-account-1",
          matchId: "match-1",
          serverInstanceId: serverIds[0]!,
          serverProcessGeneration: 1,
          expiresAtSeconds: now + 120,
        };
        assert.deepEqual(await store.createAllocation(command), { status: "created" });
        const serverState = await pool.query<{ status: string }>(
          "SELECT status FROM server_instances WHERE server_instance_id = $1",
          [command.serverInstanceId],
        );
        assert.equal(serverState.rows[0]?.status, "allocated");
        assert.deepEqual(await store.findActiveAllocation(command.accountId), {
          allocationRequestId: command.allocationRequestId,
          matchId: command.matchId,
          serverInstanceId: command.serverInstanceId,
          serverProcessGeneration: 1,
        });
        assert.deepEqual(await store.findActiveAllocationWithBuild(command.accountId), {
          allocationRequestId: command.allocationRequestId,
          matchId: command.matchId,
          serverInstanceId: command.serverInstanceId,
          serverProcessGeneration: 1,
          buildId: "test-build",
        });
      });

      await t.test("rejects duplicate allocation requests and parallel active allocations", async () => {
        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "allocation-request-1",
          accountId: "psz-account-1",
          matchId: "match-other",
          serverInstanceId: serverIds[1]!,
          serverProcessGeneration: 1,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });

        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "allocation-request-2",
          accountId: "psz-account-1",
          matchId: "match-2",
          serverInstanceId: serverIds[1]!,
          serverProcessGeneration: 1,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
      });

      await t.test("concurrent allocation attempts for one account serialize safely", async () => {
        const attempts = await Promise.all([
          store.createAllocation({
            allocationRequestId: "allocation-concurrent-a",
            accountId: "psz-account-concurrent",
            matchId: "match-concurrent-a",
            serverInstanceId: serverIds[3]!,
            serverProcessGeneration: 1,
            expiresAtSeconds: now + 120,
          }),
          store.createAllocation({
            allocationRequestId: "allocation-concurrent-b",
            accountId: "psz-account-concurrent",
            matchId: "match-concurrent-b",
            serverInstanceId: serverIds[4]!,
            serverProcessGeneration: 1,
            expiresAtSeconds: now + 120,
          }),
        ]);
        assert.equal(attempts.filter(result => result.status === "created").length, 1);
        assert.equal(attempts.filter(result => result.status === "allocation_conflict").length, 1);
        assert.ok(await store.findActiveAllocation("psz-account-concurrent"));
      });

      await t.test("expired allocations are not returned and can be replaced", async () => {
        await pool.query(
          "UPDATE match_allocations SET expires_at = clock_timestamp() - interval '1 second' " +
          "WHERE allocation_request_id = $1",
          ["allocation-request-1"],
        );
        assert.equal(await store.findActiveAllocation("psz-account-1"), null);
        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "allocation-request-3",
          accountId: "psz-account-1",
          matchId: "match-3",
          serverInstanceId: serverIds[2]!,
          serverProcessGeneration: 1,
          expiresAtSeconds: now + 120,
        }), { status: "created" });
        assert.deepEqual(await store.findActiveAllocation("psz-account-1"), {
          allocationRequestId: "allocation-request-3",
          matchId: "match-3",
          serverInstanceId: serverIds[2]!,
          serverProcessGeneration: 1,
        });
        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "allocation-request-4",
          accountId: "psz-account-retry",
          matchId: "match-retry",
          serverInstanceId: serverIds[0]!,
          serverProcessGeneration: 1,
          expiresAtSeconds: now + 120,
        }), { status: "created" });
        await pool.query(
          "UPDATE server_instances SET status = 'draining' WHERE server_instance_id = $1",
          [serverIds[2]],
        );
        assert.deepEqual(await store.findActiveAllocation("psz-account-1"), {
          allocationRequestId: "allocation-request-3",
          matchId: "match-3",
          serverInstanceId: serverIds[2],
          serverProcessGeneration: 1,
        });
      });

      await t.test("reserves one match on a server without exceeding its player capacity", async () => {
        const serverId = serverIds[7]!;
        const reservations = await Promise.all(Array.from({ length: 16 }, (_, index) =>
          store.createAllocation({
            allocationRequestId: "capacity-allocation-" + index,
            accountId: "capacity-account-" + index,
            matchId: "capacity-match",
            serverInstanceId: serverId,
            serverProcessGeneration: 1,
            expiresAtSeconds: now + 120,
          }),
        ));
        assert.equal(reservations.filter(result => result.status === "created").length, 16);
        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "capacity-allocation-overflow",
          accountId: "capacity-account-overflow",
          matchId: "capacity-match",
          serverInstanceId: serverId,
          serverProcessGeneration: 1,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "capacity-allocation-other-match",
          accountId: "capacity-account-other-match",
          matchId: "different-match",
          serverInstanceId: serverId,
          serverProcessGeneration: 1,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
      });

      await t.test("atomically allocates every player in a formed match to one healthy server", async () => {
        const accountIds = ["batch-account-a", "batch-account-b", "batch-account-c"];
        const allocationRequestIds = ["batch-request-a", "batch-request-b", "batch-request-c"];
        const result = await allocateMatch({
          matchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
          region: "europe",
          buildId: "batch-build",
          accountIds,
          allocationRequestIds,
          expiresAtSeconds: now + 120,
        });
        assert.equal(result.status, "allocated");
        if (result.status !== "allocated") return;
        assert.equal(result.serverInstanceId, serverIds[10]);
        assert.equal(result.allocations.length, 3);
        await pool.query(
          "UPDATE server_instances SET status = 'draining' WHERE server_instance_id = $1",
          [result.serverInstanceId],
        );
        const retry = await allocateMatch({
          matchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
          region: "europe",
          buildId: "batch-build",
          accountIds,
          allocationRequestIds,
          expiresAtSeconds: now + 120,
        });
        assert.equal(retry.status, "allocated");
        if (retry.status === "allocated") assert.equal(retry.serverInstanceId, result.serverInstanceId);
        for (const accountId of accountIds) {
          const active = await store.findActiveAllocation(accountId);
          assert.equal(active?.matchId, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1");
          assert.equal(active?.serverInstanceId, result.serverInstanceId);
        }
        assert.deepEqual(await allocateMatch({
          matchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
          region: "europe",
          buildId: "batch-build",
          accountIds: ["batch-account-d"],
          allocationRequestIds: ["batch-request-d"],
          expiresAtSeconds: now + 120,
        }), { status: "no_server_capacity" });
        assert.deepEqual(await allocateMatch({
          matchId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
          region: "europe",
          buildId: "batch-build",
          accountIds: ["batch-account-e"],
          allocationRequestIds: ["batch-request-e"],
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
      });

      await t.test("reuses a ready server after expiring the same players' stale allocations", async () => {
        const previousMatchId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
        const accountIds = ["reuse-account-a", "reuse-account-b"];
        const allocationRequestIds = ["reuse-request-a", "reuse-request-b"];
        for (let index = 0; index < accountIds.length; index += 1) {
          await pool.query(
            "INSERT INTO match_allocations " +
            "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
            "VALUES ($1, $2, $3, $4, 1, 'allocated', clock_timestamp() - interval '1 second')",
            ["old-" + allocationRequestIds[index], accountIds[index], previousMatchId, serverIds[11]],
          );
        }

        const result = await allocateMatch({
          matchId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2",
          region: "europe",
          buildId: "single-build",
          accountIds,
          allocationRequestIds,
          expiresAtSeconds: now + 120,
        });
        assert.equal(result.status, "allocated");
        if (result.status !== "allocated") return;
        assert.equal(result.serverInstanceId, serverIds[11]);
        assert.equal(result.allocations.length, accountIds.length);

        const previous = await pool.query<{ status: string; count: number }>(
          "SELECT status, COUNT(*)::int AS count FROM match_allocations " +
          "WHERE match_id = $1 GROUP BY status",
          [previousMatchId],
        );
        assert.deepEqual(previous.rows, [{ status: "expired", count: 2 }]);
        const current = await pool.query<{ count: number }>(
          "SELECT COUNT(*)::int AS count FROM match_allocations " +
          "WHERE match_id = $1 AND server_instance_id = $2 AND status = 'allocated' " +
          "AND expires_at > clock_timestamp()",
          ["eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2", serverIds[11]],
        );
        assert.equal(current.rows[0]?.count, 2);

        // Keep this integration test isolated: the following concurrency test
        // needs the single-build fixture server to be ready and unreserved.
        await pool.query(
          "DELETE FROM match_allocations WHERE match_id = $1",
          ["eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2"],
        );
        await pool.query(
          "UPDATE server_instances SET status = 'ready' WHERE server_instance_id = $1",
          [serverIds[11]],
        );
      });

      await t.test("rejects allocation from a worker whose lease was replaced", async () => {
        const matchId = "dddddddd-dddd-4ddd-8ddd-ddddddddddd1";
        const staleToken = randomUUID();
        await pool.query(
          "INSERT INTO matchmaking_matches (match_id, status, lease_token, locked_until, allocation_expires_at) " +
          "VALUES ($1::uuid, 'allocation_pending', $2::uuid, clock_timestamp() + interval '60 seconds', to_timestamp($3))",
          [matchId, staleToken, now + 120],
        );
        await pool.query(
          "UPDATE matchmaking_matches SET lease_token = $2::uuid WHERE match_id = $1::uuid",
          [matchId, randomUUID()],
        );
        const result = await store.allocateMatch({
          matchId,
          leaseToken: staleToken,
          region: "europe",
          buildId: "batch-build",
          accountIds: ["stale-lease-account"],
          allocationRequestIds: ["stale-lease-request"],
          expiresAtSeconds: now + 120,
        });
        assert.deepEqual(result, { status: "allocation_conflict" });
        const allocations = await pool.query("SELECT 1 FROM match_allocations WHERE match_id = $1", [matchId]);
        assert.equal(allocations.rowCount, 0);
        const server = await pool.query<{ status: string }>(
          "SELECT status FROM server_instances WHERE server_instance_id = $1",
          [serverIds[10]],
        );
        assert.equal(server.rows[0]?.status, "draining");
      });

      await t.test("concurrent matches cannot claim the same final ready server", async () => {
        const attempts = await Promise.all([
          allocateMatch({
            matchId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
            region: "europe",
            buildId: "single-build",
            accountIds: ["single-account-a"],
            allocationRequestIds: ["single-request-a"],
            expiresAtSeconds: now + 120,
          }),
          allocateMatch({
            matchId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
            region: "europe",
            buildId: "single-build",
            accountIds: ["single-account-b"],
            allocationRequestIds: ["single-request-b"],
            expiresAtSeconds: now + 120,
          }),
        ]);
        assert.equal(attempts.filter(result => result.status === "allocated").length, 1);
        assert.equal(attempts.filter(result => result.status === "no_server_capacity").length, 1);
      });

      await t.test("does not assign an occupied server without a live match reservation", async () => {
        await pool.query(
          "UPDATE server_instances SET status = 'allocated', current_players = 1 " +
          "WHERE server_instance_id = $1",
          [serverIds[8]],
        );
        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "allocation-occupied-server",
          accountId: "psz-account-occupied",
          matchId: "match-occupied",
          serverInstanceId: serverIds[8]!,
          serverProcessGeneration: 1,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
      });

      await t.test("rejects allocations that are already expired", async () => {
        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "allocation-expired-on-arrival",
          accountId: "psz-account-expired",
          matchId: "match-expired",
          serverInstanceId: serverIds[9]!,
          serverProcessGeneration: 1,
          expiresAtSeconds: now - 10,
        }), { status: "allocation_conflict" });
      });

      await t.test("refuses allocation on a server still referenced by an allocated or in-progress match", async () => {
        await pool.query(
          "INSERT INTO matchmaking_matches (match_id, server_instance_id, status) VALUES " +
          "($1::uuid, $2::uuid, 'allocated'), ($3::uuid, $4::uuid, 'in_progress')",
          [randomUUID(), serverIds[9], randomUUID(), serverIds[12]],
        );
        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "allocation-unresolved-match",
          accountId: "psz-account-unresolved",
          matchId: "match-unresolved",
          serverInstanceId: serverIds[9]!,
          serverProcessGeneration: 1,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
        assert.deepEqual(await allocateMatch({
          matchId: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
          region: "europe",
          buildId: "guard-build",
          accountIds: ["guard-account"],
          allocationRequestIds: ["guard-request"],
          expiresAtSeconds: now + 120,
        }), { status: "no_server_capacity" });
      });

      await t.test("does not return allocations assigned to offline or stale-heartbeat servers", async () => {
        await pool.query(
          "UPDATE server_instances SET status = 'offline' WHERE server_instance_id = $1",
          [serverIds[5]],
        );
        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "allocation-offline-server",
          accountId: "psz-account-offline",
          matchId: "match-offline",
          serverInstanceId: serverIds[5]!,
          serverProcessGeneration: 1,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
        assert.equal(await store.findActiveAllocation("psz-account-offline"), null);

        await pool.query(
          "UPDATE server_instances SET last_heartbeat_at = clock_timestamp() - interval '60 seconds' " +
          "WHERE server_instance_id = $1",
          [serverIds[6]],
        );
        assert.deepEqual(await store.createAllocation({
          allocationRequestId: "allocation-stale-server",
          accountId: "psz-account-stale",
          matchId: "match-stale",
          serverInstanceId: serverIds[6]!,
          serverProcessGeneration: 1,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
        assert.equal(await store.findActiveAllocation("psz-account-stale"), null);
      });
    } finally {
      await pool.end();
      await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
      await admin.end();
    }
  },
);
