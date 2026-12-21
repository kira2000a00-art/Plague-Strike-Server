import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import { runMigrations } from "../dist/migration-runner.js";
import { PostgresMatchmakingMatchStore } from "../dist/postgres-matchmaking-match-store.js";

function positiveInteger(name, fallback, min, max) {
  const raw = process.env[name]?.trim() || String(fallback);
  if (!/^\d+$/.test(raw)) throw new Error(name + " must be an integer.");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(name + " must be between " + min + " and " + max + ".");
  }
  return value;
}

function loadBenchmarkConfig() {
  if (process.env.PSZ_BENCHMARK_CONFIRM !== "DISPOSABLE_DATABASE_ONLY") {
    throw new Error("Set PSZ_BENCHMARK_CONFIRM=DISPOSABLE_DATABASE_ONLY to acknowledge that this mutates a dedicated benchmark database.");
  }
  const databaseUrl = process.env.PSZ_BENCHMARK_DATABASE_URL?.trim();
  if (!databaseUrl) throw new Error("PSZ_BENCHMARK_DATABASE_URL is required; DATABASE_URL is intentionally not used.");
  let parsed;
  try { parsed = new URL(databaseUrl); }
  catch { throw new Error("PSZ_BENCHMARK_DATABASE_URL must be a valid PostgreSQL URL."); }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("PSZ_BENCHMARK_DATABASE_URL must use PostgreSQL.");
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  if (!/(?:^|[_-])(benchmark|bench|test)(?:$|[_-])/i.test(databaseName)) {
    throw new Error("Refusing to run: database name must contain benchmark, bench, or test.");
  }
  const players = positiveInteger("PSZ_BENCHMARK_PLAYERS", 100_000, 1_000, 1_000_000);
  if (players % 10 !== 0) throw new Error("PSZ_BENCHMARK_PLAYERS must be divisible by 10.");
  const workers = positiveInteger("PSZ_BENCHMARK_WORKERS", 4, 1, 32);
  const batchSize = positiveInteger("PSZ_BENCHMARK_BATCH_SIZE", 100, 1, 100);
  const poolMax = positiveInteger("PSZ_BENCHMARK_POOL_MAX", Math.max(10, workers * 2), workers, 100);
  return { databaseUrl, players, workers, batchSize, poolMax };
}

async function loadMigrations() {
  const directory = new URL("../migrations/", import.meta.url);
  const names = (await readdir(directory))
    .filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  return Promise.all(names.map(async name => ({
    version: name.slice(0, name.indexOf("_")),
    name,
    sql: await readFile(new URL(name, directory), "utf8"),
  })));
}

async function main() {
  const config = loadBenchmarkConfig();
  const runId = randomUUID().replaceAll("-", "");
  const buildPrefix = "psz-bench-" + runId;
  const accountPrefix = "pszbench:" + runId + ":";
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.poolMax,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
  });
  let seeded = false;
  try {
    await pool.query("SELECT 1");
    await runMigrations(pool, await loadMigrations(), "up");

    const seedStarted = performance.now();
    await pool.query(
      "INSERT INTO matchmaking_tickets " +
      "(ticket_id, account_id, request_id, region, playlist, build_id, expires_at) " +
      "SELECT gen_random_uuid(), $1 || player.n::text, $2 || player.n::text, " +
      "CASE ((player.n - 1) % 5) " +
      "WHEN 0 THEN 'europe' WHEN 1 THEN 'north_america' WHEN 2 THEN 'south_america' " +
      "WHEN 3 THEN 'asia' ELSE 'oceania' END, " +
      "'mutation-wars', $3 || CASE WHEN (((player.n - 1) / 5) % 2) = 0 THEN '-a' ELSE '-b' END, " +
      "clock_timestamp() + INTERVAL '2 hours' " +
      "FROM generate_series(1, $4::integer) AS player(n)",
      [accountPrefix, "pszbenchreq:" + runId + ":", buildPrefix, config.players],
    );
    seeded = true;
    const seedSeconds = (performance.now() - seedStarted) / 1000;

    const store = new PostgresMatchmakingMatchStore(pool);
    const started = performance.now();
    const worker = async () => {
      let formed = 0;
      for (let cycle = 0; cycle < 100_000; cycle += 1) {
        const current = await store.formReadyMatches(config.batchSize);
        formed += current;
        if (current > 0) continue;
        const pending = await pool.query(
          "SELECT EXISTS (" +
          " SELECT 1 FROM (" +
          "  SELECT region, build_id FROM matchmaking_tickets " +
          "  WHERE status = 'waiting' AND playlist = 'mutation-wars' " +
          "  AND expires_at > clock_timestamp() GROUP BY region, build_id HAVING COUNT(*) >= 10" +
          " ) AS eligible" +
          ") AS pending",
        );
        if (pending.rows[0]?.pending !== true) return formed;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error("Benchmark worker exceeded the cycle safety limit.");
    };

    const workerResults = await Promise.all(
      Array.from({ length: config.workers }, () => worker()),
    );
    const elapsedSeconds = (performance.now() - started) / 1000;
    const matches = await pool.query(
      "SELECT COUNT(*)::int AS count FROM matchmaking_matches WHERE build_id LIKE $1",
      [buildPrefix + "%"],
    );
    const roster = await pool.query(
      "SELECT COUNT(*)::int AS count FROM matchmaking_match_players AS player " +
      "INNER JOIN matchmaking_matches AS match_record ON match_record.match_id = player.match_id " +
      "WHERE match_record.build_id LIKE $1",
      [buildPrefix + "%"],
    );
    const waiting = await pool.query(
      "SELECT COUNT(*)::int AS count FROM matchmaking_tickets " +
      "WHERE account_id LIKE $1 AND status = 'waiting'",
      [accountPrefix + "%"],
    );
    const matchCount = matches.rows[0]?.count ?? 0;
    const rosterCount = roster.rows[0]?.count ?? 0;
    process.stdout.write(JSON.stringify({
      benchmark: "postgres-matchmaking-formation",
      database: new URL(config.databaseUrl).pathname.replace(/^\/+/, ""),
      playersSeeded: config.players,
      workers: config.workers,
      batchSize: config.batchSize,
      poolMax: config.poolMax,
      seedSeconds: Number(seedSeconds.toFixed(3)),
      formationSeconds: Number(elapsedSeconds.toFixed(3)),
      matchesFormed: matchCount,
      rosterPlayers: rosterCount,
      waitingTicketsRemaining: waiting.rows[0]?.count ?? 0,
      matchesPerSecond: Number((matchCount / elapsedSeconds).toFixed(2)),
      playersPerSecond: Number((rosterCount / elapsedSeconds).toFixed(2)),
      workerMatchCounts: workerResults,
      note: "Database matchmaking formation benchmark only; not an HTTP, authentication, Dedicated Server, or 100k CCU end-to-end test.",
    }, null, 2) + "\n");
  } finally {
    if (seeded) {
      const matchIds = await pool.query(
        "SELECT match_id FROM matchmaking_matches WHERE build_id LIKE $1",
        [buildPrefix + "%"],
      ).catch(() => ({ rows: [] }));
      const ids = matchIds.rows.map(row => row.match_id);
      if (ids.length > 0) {
        await pool.query("DELETE FROM matchmaking_match_players WHERE match_id = ANY($1::uuid[])", [ids]).catch(() => undefined);
        await pool.query("DELETE FROM matchmaking_matches WHERE match_id = ANY($1::uuid[])", [ids]).catch(() => undefined);
      }
      await pool.query("DELETE FROM matchmaking_tickets WHERE account_id LIKE $1", [accountPrefix + "%"]).catch(() => undefined);
    }
    await pool.end();
  }
}

main().catch(error => {
  process.stderr.write("Matchmaking benchmark failed: " + (error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});
