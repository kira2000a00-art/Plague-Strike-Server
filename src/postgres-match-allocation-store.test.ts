import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";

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
      for (const migrationName of [
        "013_session_rate_limits.sql",
        "016_provider_operation_outbox.sql",
        "021_session_admission_rate_limit.sql",
        "024_idempotent_server_registration.sql",
        "025_server_registration_outbox.sql",
        "026_provider_provisioning_operations.sql",
        "027_server_process_bootstrap.sql",
        "062_provider_resource_may_exist_capacity_marker.sql",
        "063_provider_termination_confirmation.sql",
        "064_provider_provisioning_operator_audit.sql",
        "065_server_process_credential_rotations.sql",
        "028_matchmaking_tickets.sql",
        "029_matchmaking_match_formation.sql",
        "061_rename_matchmaking_playlist_to_containment.sql",
      ]) {
        const matchmakingMigration = await readFile(
          new URL("../migrations/" + migrationName, import.meta.url),
          "utf8",
        );
        await pool.query(matchmakingMigration);
      }
      const store = new PostgresMatchAllocationStore(pool, 30);
      const now = Math.floor(Date.now() / 1000);
      const serverIds = Array.from({ length: 16 }, () => randomUUID());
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
      await seedServer(serverIds[10]!, "ready", 0, "batch-build", 16);
      await seedServer(serverIds[11]!, "ready", 0, "single-build", 16);
      await seedServer(serverIds[12]!, "ready", 0, "guard-build", 16);
      await seedServer(serverIds[13]!, "ready", 0, "drain-race-build", 16);
      await seedServer(serverIds[14]!, "ready", 0, "batch-expired-owner-build", 16);
      await seedServer(serverIds[15]!, "ready", 0, "batch-expired-owner-build", 16);
      const matchIds = {
        "batch-match-1": randomUUID(),
        "batch-match-duplicate": randomUUID(),
        "deadline-match": randomUUID(),
        "single-match-a": randomUUID(),
        "single-match-b": randomUUID(),
        "guarded-batch-match": randomUUID(),
        "failed-batch-match": randomUUID(),
      };
      async function seedCanonicalMatch(
        matchId: string,
        buildId: string,
        accountIds: string[],
        allocationRequestIds: string[],
        options: { status?: string; expiresAtSeconds?: number } = {},
      ) {
        if (accountIds.length !== 10 || allocationRequestIds.length !== 10) {
          throw new TypeError("Canonical test matches require ten players.");
        }
        await pool.query(
          "INSERT INTO matchmaking_matches " +
          "(match_id, playlist, region, build_id, status, allocation_expires_at) " +
          "VALUES ($1::uuid, 'containment', 'europe', $2, $3, to_timestamp($4))",
          [matchId, buildId, options.status ?? "allocation_pending",
            options.expiresAtSeconds ?? now + 120],
        );
        for (let index = 0; index < 10; index += 1) {
          const ticketId = randomUUID();
          await pool.query(
            "INSERT INTO matchmaking_tickets " +
            "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
            "VALUES ($1::uuid, $2, $3, 'europe', 'containment', $4, 'matched', $5, to_timestamp($6))",
            [ticketId, accountIds[index], "ticket-request-" + ticketId, buildId, matchId, now + 600],
          );
          await pool.query(
            "INSERT INTO matchmaking_match_players " +
            "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
            "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
            [matchId, ticketId, accountIds[index], allocationRequestIds[index],
              index < 5 ? 0 : 1, index < 5 ? index : index - 5],
          );
        }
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

      await t.test("rejects incomplete or oversized rosters before opening a database transaction", async () => {
        await assert.rejects(
          store.allocateMatch({
            matchId: randomUUID(),
            region: "europe",
            buildId: "batch-build",
            accountIds: Array.from({ length: 9 }, (_, index) => "short-account-" + index),
            allocationRequestIds: Array.from({ length: 9 }, (_, index) => "short-request-" + index),
            expiresAtSeconds: now + 120,
          }),
          { name: "TypeError", message: "Invalid trusted match allocation command." },
        );
        await assert.rejects(
          store.allocateMatch({
            matchId: randomUUID(),
            region: "europe",
            buildId: "batch-build",
            accountIds: Array.from({ length: 11 }, (_, index) => "large-account-" + index),
            allocationRequestIds: Array.from({ length: 11 }, (_, index) => "large-request-" + index),
            expiresAtSeconds: now + 120,
          }),
          { name: "TypeError", message: "Invalid trusted match allocation command." },
        );
      });

      await t.test("atomically allocates every player in a formed match to one healthy server", async () => {
        const accountIds = Array.from({ length: 10 }, (_, index) => "batch-account-" + index);
        const allocationRequestIds = Array.from({ length: 10 }, (_, index) => "batch-request-" + index);
        await seedCanonicalMatch(matchIds["batch-match-1"], "batch-build", accountIds, allocationRequestIds);
        await seedCanonicalMatch(
          matchIds["batch-match-duplicate"], "batch-build",
          Array.from({ length: 10 }, (_, index) => "batch-duplicate-account-" + index),
          Array.from({ length: 10 }, (_, index) => "batch-duplicate-request-" + index),
        );
        const result = await store.allocateMatch({
          matchId: matchIds["batch-match-1"],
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
          "UPDATE matchmaking_matches SET status = 'allocated', server_instance_id = $2::uuid, " +
          "allocated_at = clock_timestamp() WHERE match_id = $1::uuid",
          [matchIds["batch-match-1"], result.serverInstanceId],
        );
        await pool.query(
          "UPDATE server_instances SET status = 'draining' WHERE server_instance_id = $1",
          [result.serverInstanceId],
        );
        const retry = await store.allocateMatch({
          matchId: matchIds["batch-match-1"],
          region: "europe",
          buildId: "batch-build",
          accountIds,
          allocationRequestIds,
          expiresAtSeconds: now + 120,
        });
        assert.equal(retry.status, "allocated");
        if (retry.status === "allocated") assert.equal(retry.serverInstanceId, result.serverInstanceId);
        await pool.query(
          "UPDATE matchmaking_matches SET server_instance_id = $2::uuid WHERE match_id = $1::uuid",
          [matchIds["batch-match-1"], serverIds[0]],
        );
        assert.deepEqual(await store.allocateMatch({
          matchId: matchIds["batch-match-1"],
          region: "europe",
          buildId: "batch-build",
          accountIds,
          allocationRequestIds,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
        await pool.query(
          "UPDATE matchmaking_matches SET server_instance_id = $2::uuid WHERE match_id = $1::uuid",
          [matchIds["batch-match-1"], result.serverInstanceId],
        );
        for (const accountId of accountIds) {
          const active = await store.findActiveAllocation(accountId);
          assert.equal(active?.matchId, matchIds["batch-match-1"]);
          assert.equal(active?.serverInstanceId, result.serverInstanceId);
        }
        assert.deepEqual(await store.allocateMatch({
          matchId: matchIds["batch-match-duplicate"],
          region: "europe",
          buildId: "batch-build",
          accountIds: Array.from({ length: 10 }, (_, index) => "batch-duplicate-account-" + index),
          allocationRequestIds: Array.from({ length: 10 }, (_, index) => "batch-duplicate-request-" + index),
          expiresAtSeconds: now + 120,
        }), { status: "no_server_capacity" });
        assert.deepEqual(await store.allocateMatch({
          matchId: matchIds["batch-match-1"],
          region: "europe",
          buildId: "batch-build",
          accountIds: Array.from({ length: 10 }, (_, index) => "batch-conflict-account-" + index),
          allocationRequestIds: Array.from({ length: 10 }, (_, index) => "batch-conflict-request-" + index),
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
        assert.deepEqual(await store.allocateMatch({
          matchId: randomUUID(),
          region: "europe",
          buildId: "batch-build",
          accountIds,
          allocationRequestIds,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
        assert.deepEqual(await store.allocateMatch({
          matchId: matchIds["batch-match-1"],
          region: "north_america",
          buildId: "batch-build",
          accountIds,
          allocationRequestIds,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
        assert.deepEqual(await store.allocateMatch({
          matchId: matchIds["batch-match-1"],
          region: "europe",
          buildId: "different-build",
          accountIds,
          allocationRequestIds,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
        assert.deepEqual(await store.allocateMatch({
          matchId: matchIds["batch-match-1"],
          region: "europe",
          buildId: "batch-build",
          accountIds,
          allocationRequestIds,
          expiresAtSeconds: now + 119,
        }), { status: "allocation_conflict" });
      });

      await t.test("rolls back a batch allocation when its deadline expires while waiting for account locks", async () => {
        const serverId = randomUUID();
        await seedServer(serverId, "ready", 0, "deadline-build", 16);
        let resumeAllocation!: () => void;
        const allocationResume = new Promise<void>(resolve => { resumeAllocation = resolve; });
        let notifyLockAcquired!: () => void;
        const lockAcquired = new Promise<void>(resolve => { notifyLockAcquired = resolve; });
        const gatedPool = {
          connect: async () => {
            const client = await pool.connect();
            return {
              query: async (sql: string, values?: unknown[]) => {
                const result = await client.query(sql, values as never);
                if (sql.includes("pg_advisory_xact_lock(hashtextextended($1, 0))") &&
                    typeof values?.[0] === "string" && values[0].startsWith("deadline-account-")) {
                  notifyLockAcquired();
                  await allocationResume;
                }
                return result;
              },
              release: () => client.release(),
            };
          },
        } as unknown as Pool;
        const gatedStore = new PostgresMatchAllocationStore(gatedPool, 30);
        const deadlineAccounts = Array.from({ length: 10 }, (_, index) => "deadline-account-" + index);
        const deadlineRequests = Array.from({ length: 10 }, (_, index) => "deadline-request-" + index);
        await seedCanonicalMatch(matchIds["deadline-match"], "deadline-build", deadlineAccounts, deadlineRequests);
        const expiry = Math.floor(Date.now() / 1000) + 2;
        await pool.query(
          "UPDATE matchmaking_matches SET allocation_expires_at = to_timestamp($2) WHERE match_id = $1::uuid",
          [matchIds["deadline-match"], expiry],
        );
        const pending = gatedStore.allocateMatch({
          matchId: matchIds["deadline-match"],
          region: "europe",
          buildId: "deadline-build",
          accountIds: deadlineAccounts,
          allocationRequestIds: deadlineRequests,
          expiresAtSeconds: expiry,
        });
        await lockAcquired;
        await new Promise(resolve => setTimeout(resolve, 2200));
        resumeAllocation();
        assert.deepEqual(await pending, { status: "allocation_conflict" });
        const persisted = await pool.query<{ count: number }>(
          "SELECT COUNT(*)::int AS count FROM match_allocations WHERE match_id = $1",
          [matchIds["deadline-match"]],
        );
        assert.equal(persisted.rows[0]?.count, 0);
        const server = await pool.query<{ status: string }>(
          "SELECT status FROM server_instances WHERE server_instance_id = $1::uuid",
          [serverId],
        );
        assert.equal(server.rows[0]?.status, "ready");
      });

      await t.test("concurrent matches cannot claim the same final ready server", async () => {
        const accountIdsA = Array.from({ length: 10 }, (_, index) => "single-account-a-" + index);
        const requestIdsA = Array.from({ length: 10 }, (_, index) => "single-request-a-" + index);
        const accountIdsB = Array.from({ length: 10 }, (_, index) => "single-account-b-" + index);
        const requestIdsB = Array.from({ length: 10 }, (_, index) => "single-request-b-" + index);
        await seedCanonicalMatch(matchIds["single-match-a"], "single-build", accountIdsA, requestIdsA);
        await seedCanonicalMatch(matchIds["single-match-b"], "single-build", accountIdsB, requestIdsB);
        const attempts = await Promise.all([
          store.allocateMatch({
            matchId: matchIds["single-match-a"],
            region: "europe",
            buildId: "single-build",
            accountIds: accountIdsA,
            allocationRequestIds: requestIdsA,
            expiresAtSeconds: now + 120,
          }),
          store.allocateMatch({
            matchId: matchIds["single-match-b"],
            region: "europe",
            buildId: "single-build",
            accountIds: accountIdsB,
            allocationRequestIds: requestIdsB,
            expiresAtSeconds: now + 120,
          }),
        ]);
        assert.equal(attempts.filter(result => result.status === "allocated").length, 1);
        assert.equal(attempts.filter(result => result.status === "no_server_capacity").length, 1);
      });

      await t.test("formed-match allocation preserves expired reservations owned by an unrecovered active match", async () => {
        const oldMatchId = randomUUID();
        const newMatchId = randomUUID();
        const oldServerId = serverIds[14]!;
        const oldAccounts = Array.from({ length: 10 }, (_, index) => "batch-expired-owner-" + index);
        const oldRequests = Array.from({ length: 10 }, (_, index) => "batch-expired-owner-request-" + index);
        const newAccounts = [oldAccounts[0]!, ...Array.from({ length: 9 }, (_, index) => "batch-expired-retry-" + index)];
        const newRequests = Array.from({ length: 10 }, (_, index) => "batch-expired-retry-request-" + index);

        await seedCanonicalMatch(oldMatchId, "batch-expired-owner-build", oldAccounts, oldRequests);
        await pool.query(
          "UPDATE matchmaking_matches SET status = 'allocated', server_instance_id = $2::uuid, " +
          "allocated_at = clock_timestamp() " +
          "WHERE match_id = $1::uuid",
          [oldMatchId, oldServerId],
        );
        await pool.query(
          "UPDATE server_instances SET status = 'allocated' WHERE server_instance_id = $1::uuid",
          [oldServerId],
        );
        for (let index = 0; index < oldAccounts.length; index += 1) {
          await pool.query(
            "INSERT INTO match_allocations " +
            "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
            "VALUES ($1, $2, $3, $4::uuid, 1, 'allocated', clock_timestamp() - interval '1 second')",
            [oldRequests[index], oldAccounts[index], oldMatchId, oldServerId],
          );
        }

        await seedCanonicalMatch(newMatchId, "batch-expired-owner-build", newAccounts, newRequests);
        const result = await store.allocateMatch({
          matchId: newMatchId,
          region: "europe",
          buildId: "batch-expired-owner-build",
          accountIds: newAccounts,
          allocationRequestIds: newRequests,
          expiresAtSeconds: now + 120,
        });
        assert.deepEqual(result, { status: "allocation_conflict" });

        const oldRoster = await pool.query<{ allocated: number; expired: number }>(
          "SELECT COUNT(*) FILTER (WHERE status = 'allocated')::int AS allocated, " +
          "COUNT(*) FILTER (WHERE status = 'expired')::int AS expired " +
          "FROM match_allocations WHERE match_id = $1::text",
          [oldMatchId],
        );
        assert.deepEqual(oldRoster.rows[0], { allocated: 10, expired: 0 },
          "batch allocation must not expire one player's reservation from an unrecovered active match");
        const newRoster = await pool.query<{ count: number }>(
          "SELECT COUNT(*)::int AS count FROM match_allocations WHERE match_id = $1::text",
          [newMatchId],
        );
        assert.equal(newRoster.rows[0]?.count, 0,
          "the conflicting batch must roll back without creating a partial roster");
        const candidateServer = await pool.query<{ status: string }>(
          "SELECT status FROM server_instances WHERE server_instance_id <> $1::uuid " +
          "AND build_id = 'batch-expired-owner-build' AND status = 'ready' ORDER BY created_at LIMIT 1",
          [oldServerId],
        );
        assert.equal(candidateServer.rows[0]?.status, "ready",
          "a failed batch must roll back its temporary server reservation");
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

      await t.test("refuses allocation on a server still referenced by an allocated match", async () => {
        await pool.query(
          "INSERT INTO matchmaking_matches " +
          "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at) VALUES " +
          "($1::uuid, 'containment', 'europe', 'test-build', 'allocated', " +
          "clock_timestamp() + interval '5 minutes', $2::uuid, clock_timestamp()), " +
          "($3::uuid, 'containment', 'europe', 'guard-build', 'allocated', " +
          "clock_timestamp() + interval '5 minutes', $4::uuid, clock_timestamp())",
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
        const guardedAccounts = Array.from({ length: 10 }, (_, index) => "guard-account-" + index);
        const guardedRequests = Array.from({ length: 10 }, (_, index) => "guard-request-" + index);
        await seedCanonicalMatch(matchIds["guarded-batch-match"], "guard-build", guardedAccounts, guardedRequests);
        assert.deepEqual(await store.allocateMatch({
          matchId: matchIds["guarded-batch-match"],
          region: "europe",
          buildId: "guard-build",
          accountIds: guardedAccounts,
          allocationRequestIds: guardedRequests,
          expiresAtSeconds: now + 120,
        }), { status: "no_server_capacity" });
        const failedAccounts = Array.from({ length: 10 }, (_, index) => "failed-account-" + index);
        const failedRequests = Array.from({ length: 10 }, (_, index) => "failed-request-" + index);
        await seedCanonicalMatch(
          matchIds["failed-batch-match"], "failed-build", failedAccounts, failedRequests,
          { status: "failed" },
        );
        assert.deepEqual(await store.allocateMatch({
          matchId: matchIds["failed-batch-match"],
          region: "europe",
          buildId: "failed-build",
          accountIds: failedAccounts,
          allocationRequestIds: failedRequests,
          expiresAtSeconds: now + 120,
        }), { status: "allocation_conflict" });
      });

      await t.test("match allocation cannot cross a concurrent server drain transition", async () => {
        const serverInstanceId = serverIds[13]!;
        const matchId = randomUUID();
        const accountIds = Array.from({ length: 10 }, (_, index) => "drain-race-account-" + index);
        const allocationRequestIds = Array.from({ length: 10 }, (_, index) => "drain-race-request-" + index);
        await seedCanonicalMatch(matchId, "drain-race-build", accountIds, allocationRequestIds);

        const registry = new PostgresDedicatedServerRegistry(pool, new Uint8Array(32).fill(7));
        const [allocation, drain] = await Promise.all([
          store.allocateMatch({
            matchId,
            region: "europe",
            buildId: "drain-race-build",
            accountIds,
            allocationRequestIds,
            expiresAtSeconds: now + 120,
          }),
          registry.markDraining(serverInstanceId),
        ]);

        assert.equal(drain, "draining");
        assert.ok(
          allocation.status === "no_server_capacity" ||
          (allocation.status === "allocated" && allocation.serverInstanceId === serverInstanceId),
          "allocation either wins the server row lock before drain or observes the draining transition",
        );
        const state = await pool.query<{ status: string }>(
          "SELECT status FROM server_instances WHERE server_instance_id = $1::uuid",
          [serverInstanceId],
        );
        assert.equal(state.rows[0]?.status, "draining");

        const persisted = await pool.query<{ count: number }>(
          "SELECT COUNT(*)::int AS count FROM match_allocations WHERE match_id = $1",
          [matchId],
        );
        assert.equal(persisted.rows[0]?.count, allocation.status === "allocated" ? 10 : 0);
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
