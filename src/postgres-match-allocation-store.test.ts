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
      await seedServer(serverIds[10]!, "ready", 0, "batch-build", 10);
      await seedServer(serverIds[11]!, "ready", 0, "single-build", 10);
      await seedServer(serverIds[12]!, "ready", 0, "guard-build", 4);
      await pool.query(
        "CREATE TABLE matchmaking_matches (" +
        "match_id UUID PRIMARY KEY, region TEXT NOT NULL, build_id TEXT NOT NULL, status TEXT NOT NULL, " +
        "allocation_expires_at TIMESTAMPTZ, lease_token UUID, locked_until TIMESTAMPTZ, server_instance_id UUID)",
      );
      await pool.query(
        "CREATE TABLE matchmaking_match_players (" +
        "match_id UUID NOT NULL, account_id TEXT NOT NULL, allocation_request_id TEXT NOT NULL)",
      );
      async function seedMatch(
        matchId: string, accountIds: string[], allocationRequestIds: string[],
        buildId = "batch-build", expiresAtSeconds = now + 120,
      ): Promise<string> {
        const leaseToken = randomUUID();
        await pool.query(
          "INSERT INTO matchmaking_matches " +
          "(match_id, region, build_id, status, allocation_expires_at, lease_token, locked_until) " +
          "VALUES ($1::uuid, 'europe', $2, 'allocation_pending', to_timestamp($3), $4::uuid, " +
          "clock_timestamp() + interval '5 minutes')",
          [matchId, buildId, expiresAtSeconds, leaseToken],
        );
        for (let index = 0; index < accountIds.length; index += 1) {
          await pool.query(
            "INSERT INTO matchmaking_match_players (match_id, account_id, allocation_request_id) " +
            "VALUES ($1::uuid, $2, $3)",
            [matchId, accountIds[index], allocationRequestIds[index]],
          );
        }
        return leaseToken;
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

      await t.test("recovers createAllocation after the COMMIT acknowledgement is lost", async () => {
        const command = {
          allocationRequestId: "allocation-commit-ack-loss",
          accountId: "psz-account-commit-ack-loss",
          matchId: "match-commit-ack-loss",
          serverInstanceId: serverIds[1]!,
          serverProcessGeneration: 1,
          expiresAtSeconds: now + 120,
        };
        let loseAcknowledgement = true;
        const faultPool = {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (queryText: string, values?: (string | number)[]) => {
                const result = await client.query(queryText, values);
                if (queryText.trim().toUpperCase() === "COMMIT" && loseAcknowledgement) {
                  loseAcknowledgement = false;
                  throw new Error("simulated lost allocation COMMIT acknowledgement");
                }
                return result;
              },
              release: (error?: Error) => client.release(error),
            };
          },
        } as unknown as Pool;
        const faultStore = new PostgresMatchAllocationStore(faultPool, 30);

        await assert.rejects(
          faultStore.createAllocation(command),
          /simulated lost allocation COMMIT acknowledgement/,
        );
        assert.deepEqual(await store.createAllocation(command), { status: "created" });
        assert.deepEqual(await store.createAllocation({
          ...command,
          accountId: "psz-account-different-payload",
        }), { status: "allocation_conflict" });
        assert.deepEqual(await store.createAllocation({
          ...command,
          expiresAtSeconds: command.expiresAtSeconds + 1,
        }), { status: "allocation_conflict" });
        await pool.query(
          "UPDATE server_instances SET process_generation = 2 WHERE server_instance_id = $1::uuid",
          [command.serverInstanceId],
        );
        assert.deepEqual(await store.createAllocation(command), { status: "allocation_conflict" });
        const count = await pool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM match_allocations WHERE allocation_request_id = $1",
          [command.allocationRequestId],
        );
        assert.equal(count.rows[0]?.count, "1");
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

      await t.test("rejects rosters other than ten players before opening a transaction", async () => {
        await assert.rejects(store.allocateMatch({
          matchId: "incomplete-batch-match",
          leaseToken: randomUUID(),
          region: "europe",
          buildId: "batch-build",
          accountIds: ["one-player"],
          allocationRequestIds: ["one-request"],
          expiresAtSeconds: now + 120,
        }), /Invalid trusted match allocation command/);
      });

      await t.test("atomically allocates every player in a formed match to one healthy server", async () => {
        const accountIds = Array.from({ length: 10 }, (_, index) => `batch-account-${index}`);
        const allocationRequestIds = Array.from({ length: 10 }, (_, index) => `batch-request-${index}`);
        const matchId = randomUUID();
        const leaseToken = await seedMatch(matchId, accountIds, allocationRequestIds);
        const result = await store.allocateMatch({
          matchId,
          leaseToken,
          region: "europe",
          buildId: "batch-build",
          accountIds,
          allocationRequestIds,
          expiresAtSeconds: now + 120,
        });
        assert.equal(result.status, "allocated");
        if (result.status !== "allocated") return;
        assert.equal(result.serverInstanceId, serverIds[10]);
        assert.equal(result.allocations.length, 10);
        await pool.query(
          "UPDATE server_instances SET status = 'draining' WHERE server_instance_id = $1",
          [result.serverInstanceId],
        );
        const retry = await store.allocateMatch({
          matchId,
          leaseToken,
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
          assert.equal(active?.matchId, matchId);
          assert.equal(active?.serverInstanceId, result.serverInstanceId);
        }
        const duplicateMatchId = randomUUID();
        const duplicateAccounts = Array.from({ length: 10 }, (_, index) => `batch-account-d-${index}`);
        const duplicateRequests = Array.from({ length: 10 }, (_, index) => `batch-request-d-${index}`);
        const duplicateLease = await seedMatch(duplicateMatchId, duplicateAccounts, duplicateRequests);
        assert.deepEqual(await store.allocateMatch({
          matchId: duplicateMatchId,
          leaseToken: duplicateLease,
          region: "europe",
          buildId: "batch-build",
          accountIds: Array.from({ length: 10 }, (_, index) => `batch-account-d-${index}`),
          allocationRequestIds: Array.from({ length: 10 }, (_, index) => `batch-request-d-${index}`),
          expiresAtSeconds: now + 120,
        }), { status: "no_server_capacity" });
        assert.deepEqual(await store.allocateMatch({
          matchId,
          leaseToken,
          region: "europe",
          buildId: "batch-build",
          accountIds: Array.from({ length: 10 }, (_, index) => `batch-account-e-${index}`),
          allocationRequestIds: Array.from({ length: 10 }, (_, index) => `batch-request-e-${index}`),
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
        const staleMatchId = randomUUID();
        const staleAccounts = Array.from({ length: 10 }, (_, index) => `stale-account-${index}`);
        const staleRequests = Array.from({ length: 10 }, (_, index) => `stale-request-${index}`);
        const staleLease = await seedMatch(staleMatchId, staleAccounts, staleRequests);
        await pool.query(
          "UPDATE matchmaking_matches SET locked_until = clock_timestamp() - interval '1 second' WHERE match_id = $1::uuid",
          [staleMatchId],
        );
        assert.deepEqual(await store.allocateMatch({
          matchId: staleMatchId,
          leaseToken: staleLease,
          region: "europe",
          buildId: "batch-build",
          accountIds: staleAccounts,
          allocationRequestIds: staleRequests,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
        assert.equal(await store.findActiveAllocation(staleAccounts[0]!), null);
      });

      await t.test("concurrent matches cannot claim the same final ready server", async () => {
        const accountsA = Array.from({ length: 10 }, (_, index) => `single-account-a-${index}`);
        const requestsA = Array.from({ length: 10 }, (_, index) => `single-request-a-${index}`);
        const accountsB = Array.from({ length: 10 }, (_, index) => `single-account-b-${index}`);
        const requestsB = Array.from({ length: 10 }, (_, index) => `single-request-b-${index}`);
        const matchA = randomUUID(), matchB = randomUUID();
        const leaseA = await seedMatch(matchA, accountsA, requestsA, "single-build");
        const leaseB = await seedMatch(matchB, accountsB, requestsB, "single-build");
        const attempts = await Promise.all([
          store.allocateMatch({
            matchId: matchA,
            leaseToken: leaseA,
            region: "europe",
            buildId: "single-build",
            accountIds: accountsA,
            allocationRequestIds: requestsA,
            expiresAtSeconds: now + 120,
          }),
          store.allocateMatch({
            matchId: matchB,
            leaseToken: leaseB,
            region: "europe",
            buildId: "single-build",
            accountIds: accountsB,
            allocationRequestIds: requestsB,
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
        const guardMatchId = randomUUID();
        const guardAccounts = Array.from({ length: 10 }, (_, index) => `guard-account-${index}`);
        const guardRequests = Array.from({ length: 10 }, (_, index) => `guard-request-${index}`);
        const guardLease = await seedMatch(guardMatchId, guardAccounts, guardRequests, "guard-build");
        assert.deepEqual(await store.allocateMatch({
          matchId: guardMatchId,
          leaseToken: guardLease,
          region: "europe",
          buildId: "guard-build",
          accountIds: guardAccounts,
          allocationRequestIds: guardRequests,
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
