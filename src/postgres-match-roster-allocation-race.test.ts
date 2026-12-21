import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresMatchAllocationStore } from "./postgres-match-allocation-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL match allocation serializes overlapping ten-player rosters", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_roster_race_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 3 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 6,
    options: " -c search_path=" + schema,
  });

  try {
    for (const name of [
      "001_admission_store.sql",
      "004_match_allocations.sql",
      "013_session_rate_limits.sql",
      "014_dedicated_server_registry.sql",
      "016_provider_operation_outbox.sql",
      "021_session_admission_rate_limit.sql",
      "022_server_process_credentials.sql",
      "023_bind_admission_to_server_process_generation.sql",
      "024_idempotent_server_registration.sql",
      "025_server_registration_outbox.sql",
      "026_provider_provisioning_operations.sql",
      "027_server_process_bootstrap.sql",
      "028_matchmaking_tickets.sql",
      "029_matchmaking_match_formation.sql",
      "061_rename_matchmaking_playlist_to_containment.sql",
      "062_provider_resource_may_exist_capacity_marker.sql",
      "063_provider_termination_confirmation.sql",
      "064_provider_provisioning_operator_audit.sql",
      "065_server_process_credential_rotations.sql",
    ]) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const store = new PostgresMatchAllocationStore(pool, 30);
    const now = Math.floor(Date.now() / 1000);
    const serverIds = [randomUUID(), randomUUID()];
    for (let index = 0; index < serverIds.length; index += 1) {
      await pool.query(
        "INSERT INTO server_instances " +
        "(server_instance_id, provider_server_id, region, build_id, game_port, max_players, current_players, status, " +
        "heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, process_generation) " +
        "VALUES ($1::uuid, $2, 'europe', 'roster-race-build', $3, 10, 0, 'ready', 1, " +
        "clock_timestamp(), $4, 1)",
        [serverIds[index], "roster-race-provider-" + index, 7800 + index, String(index + 1).padStart(64, "0")],
      );
    }

    const matchIds = [randomUUID(), randomUUID()];
    const accountIds = Array.from({ length: 10 }, (_, index) => "shared-roster-account-" + index);
    const requestIds = matchIds.map((_, matchIndex) =>
      accountIds.map((__, playerIndex) => "roster-race-" + matchIndex + "-" + playerIndex));

    for (let matchIndex = 0; matchIndex < matchIds.length; matchIndex += 1) {
      const matchId = matchIds[matchIndex]!;
      await pool.query(
        "INSERT INTO matchmaking_matches " +
        "(match_id, playlist, region, build_id, status, allocation_expires_at) " +
        "VALUES ($1::uuid, 'containment', 'europe', 'roster-race-build', 'allocation_pending', to_timestamp($2))",
        [matchId, now + 180],
      );
      for (let playerIndex = 0; playerIndex < accountIds.length; playerIndex += 1) {
        const ticketId = randomUUID();
        await pool.query(
          "INSERT INTO matchmaking_tickets " +
          "(ticket_id, account_id, request_id, region, playlist, build_id, status, match_id, expires_at) " +
          "VALUES ($1::uuid, $2, $3, 'europe', 'containment', 'roster-race-build', 'matched', $4, to_timestamp($5))",
          [ticketId, accountIds[playerIndex], "roster-ticket-" + matchIndex + "-" + playerIndex, matchId, now + 600],
        );
        await pool.query(
          "INSERT INTO matchmaking_match_players " +
          "(match_id, ticket_id, account_id, allocation_request_id, team, team_slot) " +
          "VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)",
          [matchId, ticketId, accountIds[playerIndex], requestIds[matchIndex]![playerIndex],
            playerIndex < 5 ? 0 : 1, playerIndex < 5 ? playerIndex : playerIndex - 5],
        );
      }
    }

    const outcomes = await Promise.all(matchIds.map((matchId, index) =>
      store.allocateMatch({
        matchId,
        region: "europe",
        buildId: "roster-race-build",
        accountIds,
        allocationRequestIds: requestIds[index]!,
        expiresAtSeconds: now + 180,
      }),
    ));

    assert.equal(outcomes.filter(result => result.status === "allocated").length, 1,
      "only one formed match may reserve a shared account roster");
    assert.equal(outcomes.filter(result => result.status === "allocation_conflict").length, 1,
      "the losing match must fail as an allocation conflict, not partially allocate");
    const persisted = await pool.query<{ match_id: string; count: number }>(
      "SELECT match_id, COUNT(*)::int AS count FROM match_allocations " +
      "WHERE account_id = ANY($1::text[]) AND status = 'allocated' GROUP BY match_id",
      [accountIds],
    );
    assert.equal(persisted.rowCount, 1);
    assert.equal(persisted.rows[0]?.count, 10);
    const servers = await pool.query<{ status: string; current_players: number }>(
      "SELECT status, current_players FROM server_instances ORDER BY game_port",
    );
    assert.deepEqual(servers.rows.map(server => server.status).sort(), ["allocated", "ready"],
      "the losing transaction must roll back its server claim");
    assert.ok(servers.rows.every(server => server.current_players === 0));
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
