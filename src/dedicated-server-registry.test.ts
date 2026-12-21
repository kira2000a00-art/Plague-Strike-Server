import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import { runMigrations } from "./migration-runner.js";

const databaseUrl = process.env.DATABASE_URL;

test("dedicated server registry provisions, authenticates heartbeats and marks stale instances offline", { skip: !databaseUrl }, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const providerServerId = `registry-test-${randomUUID()}`;
  const registry = new PostgresDedicatedServerRegistry(pool, new Uint8Array(32).fill(9));
  let serverInstanceId: string | undefined;
  let concurrentServerInstanceId: string | undefined;
  try {
    const names = (await readdir(new URL("../migrations/", import.meta.url)))
      .filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name)).sort();
    const migrations = await Promise.all(names.map(async name => ({
      version: name.slice(0, name.indexOf("_")),
      name,
      sql: await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"),
    })));
    await runMigrations(pool, migrations, "up");

    const registrationCommand = {
      registrationRequestId: randomUUID(),
      providerServerId,
      region: "europe" as const,
      buildId: "psz-0.1.0",
      gamePort: 27015,
      maxPlayers: 16,
      heartbeatToken: "pszsrv_" + "R".repeat(43),
      admissionCredential: "pszproc_" + "S".repeat(43),
    };
    const provisioned = await registry.provision(registrationCommand);
    if (typeof provisioned === "string") throw new Error("Expected a newly provisioned server.");
    assert.equal(provisioned.registration, "created");
    const recoveredRegistration = await registry.provision(registrationCommand);
    if (typeof recoveredRegistration === "string") throw new Error("Expected registration retry recovery.");
    assert.equal(recoveredRegistration.registration, "replayed");
    assert.deepEqual(recoveredRegistration, { ...provisioned, registration: "replayed" });
    assert.equal(recoveredRegistration.serverInstanceId, provisioned.serverInstanceId);
    assert.equal(recoveredRegistration.heartbeatToken, provisioned.heartbeatToken);
    assert.equal(recoveredRegistration.admissionCredential, provisioned.admissionCredential);
    assert.equal(
      await registry.provision({ ...registrationCommand, admissionCredential: "pszproc_" + "T".repeat(43) }),
      "registration_conflict",
    );
    const concurrentCommand = {
      ...registrationCommand,
      registrationRequestId: randomUUID(),
      providerServerId: providerServerId + "-concurrent",
      heartbeatToken: "pszsrv_" + "U".repeat(43),
      admissionCredential: "pszproc_" + "V".repeat(43),
    };
    const concurrentResults = await Promise.all([
      registry.provision(concurrentCommand),
      registry.provision(concurrentCommand),
    ]);
    const concurrentFirst = concurrentResults[0];
    const concurrentSecond = concurrentResults[1];
    if (typeof concurrentFirst === "string" || typeof concurrentSecond === "string") {
      throw new Error("Concurrent exact registration requests must both resolve.");
    }
    assert.equal(concurrentFirst.serverInstanceId, concurrentSecond.serverInstanceId);
    assert.deepEqual(
      [concurrentFirst.registration, concurrentSecond.registration].sort(),
      ["created", "replayed"],
    );

    concurrentServerInstanceId = concurrentFirst.serverInstanceId;

    const concurrentRotationCommand = {
      rotationId: randomUUID(),
      expectedProcessGeneration: 1,
      admissionCredential: "pszproc_" + "W".repeat(43),
    };
    const concurrentRotations = await Promise.all([
      registry.rotateAdmissionCredential(concurrentServerInstanceId, concurrentRotationCommand),
      registry.rotateAdmissionCredential(concurrentServerInstanceId, concurrentRotationCommand),
    ]);
    for (const result of concurrentRotations) {
      assert.deepEqual(result, {
        serverInstanceId: concurrentServerInstanceId,
        admissionCredential: concurrentRotationCommand.admissionCredential,
        processGeneration: 2,
      }, "concurrent retries with the same candidate must converge on one generation");
    }
    assert.equal(await registry.rotateAdmissionCredential(concurrentServerInstanceId, {
      rotationId: randomUUID(),
      expectedProcessGeneration: 1,
      admissionCredential: "pszproc_" + "X".repeat(43),
    }), "generation_conflict", "a competing candidate must not replace the winner");
    const concurrentRotationState = await pool.query<{ process_generation: string; heartbeat_sequence: string }>(
      "SELECT process_generation, heartbeat_sequence FROM server_instances WHERE server_instance_id = $1::uuid",
      [concurrentServerInstanceId],
    );
    assert.deepEqual(concurrentRotationState.rows[0], {
      process_generation: "2",
      heartbeat_sequence: "0",
    });

    const lifecycleRotationCommand = {
      rotationId: randomUUID(),
      expectedProcessGeneration: 2,
      admissionCredential: "pszproc_" + "L".repeat(43),
    };
    const [lifecycleRotation, lifecycleDrain] = await Promise.all([
      registry.rotateAdmissionCredential(concurrentServerInstanceId, lifecycleRotationCommand),
      registry.markDraining(concurrentServerInstanceId),
    ]);
    assert.equal(lifecycleDrain, "draining");
    assert.ok(
      lifecycleRotation === "busy" ||
      (typeof lifecycleRotation === "object" && lifecycleRotation.processGeneration === 3),
      "rotation may commit before drain or be rejected after drain, but must not cross the lifecycle transition",
    );
    const afterDrain = await pool.query<{ status: string; process_generation: string }>(
      "SELECT status, process_generation FROM server_instances WHERE server_instance_id = $1::uuid",
      [concurrentServerInstanceId],
    );
    assert.equal(afterDrain.rows[0]?.status, "draining");
    assert.equal(
      afterDrain.rows[0]?.process_generation,
      typeof lifecycleRotation === "object" ? "3" : "2",
    );
    assert.equal(await registry.rotateAdmissionCredential(concurrentServerInstanceId, {
      rotationId: randomUUID(),
      expectedProcessGeneration: Number(afterDrain.rows[0]?.process_generation),
      admissionCredential: "pszproc_" + "M".repeat(43),
    }), "busy", "a draining server must reject new process credential rotations");

    const lifecycleTermination = await registry.markTerminated(concurrentServerInstanceId);
    assert.equal(typeof lifecycleTermination, "object");
    if (typeof lifecycleTermination === "string") {
      throw new Error("Expected provider termination to be queued after draining.");
    }
    assert.equal(lifecycleTermination.status, "termination_queued");
    assert.equal(await registry.rotateAdmissionCredential(concurrentServerInstanceId, {
      rotationId: randomUUID(),
      expectedProcessGeneration: Number(afterDrain.rows[0]?.process_generation),
      admissionCredential: "pszproc_" + "N".repeat(43),
    }), "terminated", "a terminated server must reject process credential rotation");
    const terminatedState = await pool.query<{ status: string; admission_credential_hash: string | null }>(
      "SELECT status, admission_credential_hash FROM server_instances WHERE server_instance_id = $1::uuid",
      [concurrentServerInstanceId],
    );
    assert.deepEqual(terminatedState.rows[0], {
      status: "terminated",
      admission_credential_hash: null,
    });

    serverInstanceId = provisioned.serverInstanceId;
    assert.match(provisioned.heartbeatToken, /^pszsrv_[A-Za-z0-9_-]{43}$/);
    assert.match(provisioned.admissionCredential, /^pszproc_[A-Za-z0-9_-]{43}$/);
    assert.equal(provisioned.processGeneration, 1);

    const stored = await pool.query<{ heartbeat_token_hash: string; admission_credential_hash: string; process_generation: string }>(
      "SELECT heartbeat_token_hash, admission_credential_hash, process_generation FROM server_instances WHERE server_instance_id = $1",
      [serverInstanceId],
    );
    assert.equal(stored.rows[0]?.heartbeat_token_hash,
      createHash("sha256").update(provisioned.heartbeatToken).digest("hex"));
    assert.notEqual(stored.rows[0]?.heartbeat_token_hash, provisioned.heartbeatToken);
    assert.equal(stored.rows[0]?.admission_credential_hash, createHash("sha256").update(provisioned.admissionCredential).digest("hex"));
    assert.notEqual(stored.rows[0]?.admission_credential_hash, provisioned.admissionCredential);
    assert.equal(stored.rows[0]?.process_generation, "1");
    const registrationRecord = await pool.query<{ registration_request_id: string }>(
      "SELECT registration_request_id FROM server_instances WHERE server_instance_id = $1",
      [serverInstanceId],
    );
    assert.equal(registrationRecord.rows[0]?.registration_request_id, registrationCommand.registrationRequestId);
    assert.equal(await registry.authenticateAdmissionCredential(serverInstanceId, provisioned.admissionCredential), 1);

    await pool.query(
      "UPDATE server_instances SET heartbeat_sequence = 17 WHERE server_instance_id = $1",
      [serverInstanceId],
    );

    const rotationCommand = {
      rotationId: randomUUID(),
      expectedProcessGeneration: 1,
      admissionCredential: "pszproc_" + "D".repeat(43),
    };
    const rotatedCredential = await registry.rotateAdmissionCredential(serverInstanceId, rotationCommand);
    assert.notEqual(rotatedCredential, "not_found");
    assert.notEqual(rotatedCredential, "terminated");
    if (typeof rotatedCredential === "string") throw new Error("Expected a rotated process credential.");
    assert.equal(rotatedCredential.processGeneration, 2);
    assert.deepEqual(await registry.rotateAdmissionCredential(serverInstanceId, rotationCommand), rotatedCredential,
      "retry after a lost response must return the same credential without advancing generation");
    const durableRotation = await pool.query<{ admission_credential_ciphertext: string }>(
      "SELECT admission_credential_ciphertext FROM server_process_credential_rotations WHERE rotation_id = $1::uuid",
      [rotationCommand.rotationId],
    );
    assert.equal(durableRotation.rowCount, 1, "the rotation result must be durably recorded");
    assert.equal(durableRotation.rows[0]!.admission_credential_ciphertext.includes(rotationCommand.admissionCredential), false,
      "the raw candidate must not be stored in PostgreSQL");
    const restartedRegistry = new PostgresDedicatedServerRegistry(pool, new Uint8Array(32).fill(9));
    assert.deepEqual(await restartedRegistry.rotateAdmissionCredential(serverInstanceId, rotationCommand), rotatedCredential,
      "a fresh registry instance must recover the same credential after a lost response");
    assert.match(rotatedCredential.admissionCredential, /^pszproc_[A-Za-z0-9_-]{43}$/);
    const rotatedStored = await pool.query<{ admission_credential_hash: string; process_generation: string; heartbeat_sequence: string }>(
      "SELECT admission_credential_hash, process_generation, heartbeat_sequence FROM server_instances WHERE server_instance_id = $1",
      [serverInstanceId],
    );
    assert.equal(rotatedStored.rows[0]?.admission_credential_hash, createHash("sha256").update(rotatedCredential.admissionCredential).digest("hex"));
    assert.notEqual(rotatedStored.rows[0]?.admission_credential_hash, createHash("sha256").update(provisioned.admissionCredential).digest("hex"));
    assert.equal(rotatedStored.rows[0]?.process_generation, "2");
    assert.equal(rotatedStored.rows[0]?.heartbeat_sequence, "0", "a new process generation starts a fresh heartbeat sequence");
    assert.equal(await registry.authenticateAdmissionCredential(serverInstanceId, provisioned.admissionCredential), null);
    assert.equal(await registry.authenticateAdmissionCredential(serverInstanceId, rotatedCredential.admissionCredential), 2);
    assert.equal(await registry.rotateAdmissionCredential(serverInstanceId, {
      rotationId: randomUUID(),
      expectedProcessGeneration: 1,
      admissionCredential: "pszproc_" + "E".repeat(43),
    }), "generation_conflict", "a different retry candidate must not rotate a second time");

    const staleCredentialHeartbeat = await registry.heartbeat(provisioned.heartbeatToken, provisioned.admissionCredential, {
      processGeneration: 1, sequence: 1, status: "ready", currentPlayers: 3,
    });
    assert.deepEqual(staleCredentialHeartbeat, { status: "not_found" });

    const staleHeartbeat = await registry.heartbeat(provisioned.heartbeatToken, rotatedCredential.admissionCredential, {
      processGeneration: 1, sequence: 1, status: "ready", currentPlayers: 3,
    });
    assert.deepEqual(staleHeartbeat, { status: "stale_process" });

    const first = await registry.heartbeat(provisioned.heartbeatToken, rotatedCredential.admissionCredential, {
      processGeneration: 2, sequence: 1, status: "ready", currentPlayers: 3,
    });
    assert.deepEqual(first, {
      status: "accepted", serverInstanceId, serverStatus: "ready",
    });
    assert.deepEqual(await registry.rotateAdmissionCredential(serverInstanceId, rotationCommand), rotatedCredential,
      "a retry after the replacement process starts must return the already-committed credential");
    const sequenceAfterRotationRetry = await pool.query<{ heartbeat_sequence: string }>(
      "SELECT heartbeat_sequence FROM server_instances WHERE server_instance_id = $1",
      [serverInstanceId],
    );
    assert.equal(sequenceAfterRotationRetry.rows[0]?.heartbeat_sequence, "1",
      "an idempotent rotation retry must not reset the replacement process heartbeat sequence");

    const replay = await registry.heartbeat(provisioned.heartbeatToken, rotatedCredential.admissionCredential, {
      processGeneration: 2, sequence: 1, status: "ready", currentPlayers: 3,
    });
    assert.deepEqual(replay, { status: "replayed" });

    await assert.rejects(
      registry.heartbeat(provisioned.heartbeatToken, rotatedCredential.admissionCredential, {
        processGeneration: 2, sequence: 2, status: "ready", currentPlayers: 17,
      }),
      /capacity/,
    );

    await pool.query(
      "UPDATE server_instances SET status = 'allocated' WHERE server_instance_id = $1",
      [serverInstanceId],
    );
    assert.equal(await registry.rotateAdmissionCredential(serverInstanceId, {
      rotationId: randomUUID(),
      expectedProcessGeneration: 2,
      admissionCredential: "pszproc_" + "F".repeat(43),
    }), "busy", "an allocated server must not have its process credential rotated");
    const preserved = await registry.heartbeat(provisioned.heartbeatToken, rotatedCredential.admissionCredential, {
      processGeneration: 2, sequence: 2, status: "ready", currentPlayers: 4,
    });
    assert.deepEqual(preserved, {
      status: "accepted", serverInstanceId, serverStatus: "allocated",
    });
    const idleAfterMatch = await registry.heartbeat(provisioned.heartbeatToken, rotatedCredential.admissionCredential, {
      processGeneration: 2, sequence: 3, status: "ready", currentPlayers: 0,
    });
    assert.deepEqual(idleAfterMatch, {
      status: "accepted", serverInstanceId, serverStatus: "ready",
    }, "an allocator-owned server becomes ready only after a fresh zero-player heartbeat and no active allocations");

    // Hold the server row while a heartbeat is in flight. The stale sweep
    // must skip the locked row rather than offline a process that is refreshing
    // its lease; after the lock is released the heartbeat must commit normally.
    await pool.query(
      "UPDATE server_instances SET current_players = 4, " +
      "last_heartbeat_at = clock_timestamp() - INTERVAL '1 hour' WHERE server_instance_id = $1",
      [serverInstanceId],
    );
    const heartbeatBarrier = await pool.connect();
    let barrierOpen = false;
    let racingHeartbeat: ReturnType<typeof registry.heartbeat> | undefined;
    let racingHeartbeatResult: Awaited<ReturnType<typeof registry.heartbeat>> | undefined;
    try {
      await heartbeatBarrier.query("BEGIN");
      barrierOpen = true;
      await heartbeatBarrier.query(
        "SELECT server_instance_id FROM server_instances WHERE server_instance_id = $1 FOR UPDATE",
        [serverInstanceId],
      );
      racingHeartbeat = registry.heartbeat(provisioned.heartbeatToken, rotatedCredential.admissionCredential, {
        processGeneration: 2, sequence: 4, status: "ready", currentPlayers: 0,
      });
      let heartbeatWaiting = false;
      const waitDeadline = Date.now() + 10000;
      while (Date.now() < waitDeadline) {
        const waiting = await pool.query<{ count: number }>(
          "SELECT COUNT(*)::int AS count FROM pg_stat_activity " +
          "WHERE wait_event_type = 'Lock' AND query LIKE '%heartbeat_token_hash = $1%'",
        );
        if ((waiting.rows[0]?.count ?? 0) > 0) {
          heartbeatWaiting = true;
          break;
        }
        await pool.query("SELECT pg_sleep(0.01)");
      }
      assert.equal(heartbeatWaiting, true, "heartbeat must be waiting on the held server row lock");
      assert.equal(await registry.markStale({ staleAfterSeconds: 30, limit: 10 }), 0,
        "SKIP LOCKED must leave a server alone while its heartbeat transaction owns the row");
      await heartbeatBarrier.query("COMMIT");
      barrierOpen = false;
      racingHeartbeatResult = await racingHeartbeat;
    } finally {
      if (barrierOpen) await heartbeatBarrier.query("ROLLBACK").catch(() => undefined);
      if (racingHeartbeat) await Promise.resolve(racingHeartbeat).catch(() => undefined);
      heartbeatBarrier.release();
    }
    assert.deepEqual(racingHeartbeatResult, {
      status: "accepted", serverInstanceId, serverStatus: "ready",
    });
    const refreshed = await pool.query<{ status: string; current_players: number; fresh: boolean }>(
      "SELECT status, current_players, " +
      "(last_heartbeat_at > clock_timestamp() - interval '30 seconds') AS fresh " +
      "FROM server_instances WHERE server_instance_id = $1",
      [serverInstanceId],
    );
    assert.deepEqual(refreshed.rows[0], { status: "ready", current_players: 0, fresh: true });

    await pool.query(
      "UPDATE server_instances SET current_players = 4, " +
      "last_heartbeat_at = clock_timestamp() - INTERVAL '1 hour' WHERE server_instance_id = $1",
      [serverInstanceId],
    );
    assert.equal(await registry.markStale({ staleAfterSeconds: 30, limit: 10 }), 1);
    const offline = await pool.query<{ status: string; current_players: number }>(
      "SELECT status, current_players FROM server_instances WHERE server_instance_id = $1",
      [serverInstanceId],
    );
    assert.deepEqual(offline.rows[0], { status: "offline", current_players: 4 },
      "a missed heartbeat must not be interpreted as proof that connected players disconnected");
    assert.equal(await registry.markTerminated(serverInstanceId), "still_in_use",
      "the last reported non-zero player count must continue to block termination after heartbeat expiry");

    const offlineReady = await registry.heartbeat(provisioned.heartbeatToken, rotatedCredential.admissionCredential, {
      processGeneration: 2, sequence: 5, status: "ready", currentPlayers: 1,
    });
    assert.deepEqual(offlineReady, {
      status: "accepted", serverInstanceId, serverStatus: "offline",
    });
    const refreshedOfflinePlayers = await pool.query<{ status: string; current_players: number }>(
      "SELECT status, current_players FROM server_instances WHERE server_instance_id = $1",
      [serverInstanceId],
    );
    assert.deepEqual(refreshedOfflinePlayers.rows[0], { status: "offline", current_players: 1 },
      "an authenticated heartbeat may refresh telemetry without making an offline server allocatable");
    assert.equal(await registry.markTerminated(serverInstanceId), "still_in_use",
      "a fresh non-zero player count must continue to block termination");

    const restarting = await registry.heartbeat(provisioned.heartbeatToken, rotatedCredential.admissionCredential, {
      processGeneration: 2, sequence: 6, status: "starting", currentPlayers: 0,
    });
    assert.deepEqual(restarting, {
      status: "accepted", serverInstanceId, serverStatus: "starting",
    });

    const recovered = await registry.heartbeat(provisioned.heartbeatToken, rotatedCredential.admissionCredential, {
      processGeneration: 2, sequence: 7, status: "ready", currentPlayers: 0,
    });
    assert.deepEqual(recovered, {
      status: "accepted", serverInstanceId, serverStatus: "ready",
    });

    // Even an offline server cannot rotate while a live allocation remains.
    await pool.query(
      "UPDATE server_instances SET status = 'offline', current_players = 0 WHERE server_instance_id = $1",
      [serverInstanceId],
    );
    await pool.query(
      "INSERT INTO match_allocations (allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, expires_at) " +
      "VALUES ('registry-rotation-live-allocation', 'registry-rotation-account', 'registry-rotation-match', $1, 2, to_timestamp($2))",
      [serverInstanceId, Math.floor(Date.now() / 1000) + 120],
    );
    assert.equal(await registry.rotateAdmissionCredential(serverInstanceId, {
      rotationId: randomUUID(),
      expectedProcessGeneration: 2,
      admissionCredential: "pszproc_" + "G".repeat(43),
    }), "busy", "an offline server with an unexpired allocation must not rotate");
    await pool.query(
      "UPDATE match_allocations SET expires_at = clock_timestamp() - INTERVAL '1 second' " +
      "WHERE allocation_request_id = 'registry-rotation-live-allocation'",
    );
    await pool.query(
      "UPDATE server_instances SET status = 'ready' WHERE server_instance_id = $1",
      [serverInstanceId],
    );

    assert.equal(await registry.markDraining(serverInstanceId), "draining");
    assert.equal(await registry.markDraining(serverInstanceId), "draining");
    const drainPreserved = await registry.heartbeat(provisioned.heartbeatToken, rotatedCredential.admissionCredential, {
      processGeneration: 2, sequence: 8, status: "ready", currentPlayers: 0,
    });
    assert.deepEqual(drainPreserved, {
      status: "accepted", serverInstanceId, serverStatus: "draining",
    });

    const now = Math.floor(Date.now() / 1000);
    await pool.query(
      "INSERT INTO match_allocations (allocation_request_id, account_id, match_id, server_instance_id, expires_at) " +
      "VALUES ('registry-live-allocation', 'registry-account', 'registry-match', $1, to_timestamp($2))",
      [serverInstanceId, now + 120],
    );
    await pool.query(
      "INSERT INTO admission_reservations (reservation_id, allocation_request_id, account_id, match_id, server_instance_id, expires_at) " +
      "VALUES ('registry-live-reservation', 'registry-live-allocation', 'registry-account', 'registry-match', $1, to_timestamp($2))",
      [serverInstanceId, now + 120],
    );
    assert.equal(await registry.markTerminated(serverInstanceId), "still_in_use");
    await pool.query(
      "UPDATE match_allocations SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE allocation_request_id = 'registry-live-allocation'",
    );
    await pool.query(
      "UPDATE admission_reservations SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE reservation_id = 'registry-live-reservation'",
    );
    const termination = await registry.markTerminated(serverInstanceId);
    assert.equal(typeof termination, "object");
    if (typeof termination === "string") throw new Error("Expected durable provider termination operation.");
    assert.equal(termination.status, "termination_queued");
    const terminationRetry = await registry.markTerminated(serverInstanceId);
    assert.deepEqual(terminationRetry, termination);
    const providerOperations = await pool.query<{
      operation_id: string; status: string; provider_server_id: string; operation_type: string;
    }>(
      "SELECT operation_id, status, provider_server_id, operation_type FROM provider_operations WHERE server_instance_id = $1",
      [serverInstanceId],
    );
    assert.deepEqual(providerOperations.rows[0], {
      operation_id: termination.operationId,
      status: "pending",
      provider_server_id: providerServerId,
      operation_type: "terminate_server",
    });
    const lifecycleRows = await pool.query<{ allocation_status: string; reservation_status: string }>(
      "SELECT allocation.status AS allocation_status, reservation.status AS reservation_status " +
      "FROM match_allocations AS allocation INNER JOIN admission_reservations AS reservation " +
      "ON reservation.allocation_request_id = allocation.allocation_request_id " +
      "WHERE allocation.allocation_request_id = 'registry-live-allocation'",
    );
    assert.deepEqual(lifecycleRows.rows[0], { allocation_status: "expired", reservation_status: "expired" });
    assert.deepEqual(
      await registry.heartbeat(provisioned.heartbeatToken, rotatedCredential.admissionCredential, {
        processGeneration: 2, sequence: 9, status: "ready", currentPlayers: 0,
      }),
      { status: "not_found" },
    );

    assert.deepEqual(
      await registry.heartbeat("pszsrv_" + "A".repeat(43), rotatedCredential.admissionCredential, {
        processGeneration: 2, sequence: 1, status: "ready", currentPlayers: 0,
      }),
      { status: "not_found" },
    );
  } finally {
    if (serverInstanceId) {
      await pool.query("DELETE FROM provider_operations WHERE server_instance_id = $1", [serverInstanceId]).catch(() => undefined);
      await pool.query("DELETE FROM server_instances WHERE server_instance_id = $1", [serverInstanceId]).catch(() => undefined);
    }
    if (concurrentServerInstanceId) {
      await pool.query("DELETE FROM provider_operations WHERE server_instance_id = $1", [concurrentServerInstanceId]).catch(() => undefined);
      await pool.query("DELETE FROM server_process_credential_rotations WHERE server_instance_id = $1", [concurrentServerInstanceId]).catch(() => undefined);
      await pool.query("DELETE FROM server_instances WHERE server_instance_id = $1", [concurrentServerInstanceId]).catch(() => undefined);
    }
    await pool.end();
  }
});


test("server process cannot rotate or heartbeat back to ready while an expired match remains unresolved", {
  skip: !databaseUrl,
}, async () => {
  const schema = "psz_registry_expired_match_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 2,
    options: "-c search_path=" + schema,
  });
  const registry = new PostgresDedicatedServerRegistry(pool, new Uint8Array(32).fill(9));
  const registrationRequestId = randomUUID();
  const providerServerId = "registry-expired-match-" + randomUUID();
  const heartbeatToken = "pszsrv_" + "W".repeat(43);
  const admissionCredential = "pszproc_" + "X".repeat(43);
  const matchId = randomUUID();
  const allocationRequestId = "expired-match-rotation-" + randomUUID();
  let serverInstanceId: string | undefined;
  try {
    const names = (await readdir(new URL("../migrations/", import.meta.url)))
      .filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name)).sort();
    for (const name of names) {
      await pool.query(await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"));
    }

    const provisioned = await registry.provision({
      registrationRequestId,
      providerServerId,
      region: "europe",
      buildId: "psz-0.1.0",
      gamePort: 27016,
      maxPlayers: 10,
      heartbeatToken,
      admissionCredential,
    });
    if (typeof provisioned === "string") throw new Error("Expected a provisioned server.");
    serverInstanceId = provisioned.serverInstanceId;

    await pool.query(
      "UPDATE server_instances SET status = 'offline', current_players = 0 WHERE server_instance_id = $1::uuid",
      [serverInstanceId],
    );
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, " +
      "allocated_at, started_at, lease_expires_at, lifecycle_sequence, last_lifecycle_event) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'psz-0.1.0', 'in_progress', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes', " +
      "clock_timestamp() - interval '2 minutes', clock_timestamp() - interval '1 second', 1, 'renew')",
      [matchId, serverInstanceId],
    );
    await pool.query(
      "INSERT INTO match_allocations " +
      "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
      "VALUES ($1, 'expired-match-account', $2, $3::uuid, 1, 'allocated', clock_timestamp() - interval '1 second')",
      [allocationRequestId, matchId, serverInstanceId],
    );

    assert.equal(await registry.rotateAdmissionCredential(serverInstanceId, {
      rotationId: randomUUID(),
      expectedProcessGeneration: 1,
      admissionCredential: "pszproc_" + "Y".repeat(43),
    }), "busy", "an expired allocation must not permit process rotation while its match is still in_progress");

    const lateHeartbeat = await registry.heartbeat(heartbeatToken, admissionCredential, {
      processGeneration: 1,
      sequence: 1,
      status: "ready",
      currentPlayers: 0,
    });
    assert.deepEqual(lateHeartbeat, {
      status: "accepted",
      serverInstanceId,
      serverStatus: "offline",
    }, "a late heartbeat must not make a server reusable before match recovery");
    assert.equal(
      await registry.markTerminated(serverInstanceId),
      "still_in_use",
      "an expired but unresolved match must be recovered before the server can be terminated",
    );


    await pool.query(
      "UPDATE matchmaking_matches SET status = 'failed', server_instance_id = NULL, allocated_at = NULL, " +
      "started_at = NULL, lease_expires_at = NULL, last_error_code = 'match_lease_expired' " +
      "WHERE match_id = $1::uuid",
      [matchId],
    );
    const rotated = await registry.rotateAdmissionCredential(serverInstanceId, {
      rotationId: randomUUID(),
      expectedProcessGeneration: 1,
      admissionCredential: "pszproc_" + "Y".repeat(43),
    });
    assert.equal(typeof rotated, "object");
    if (typeof rotated === "string") throw new Error("Expected process rotation after recovery.");
    assert.equal(rotated.processGeneration, 2);

    const allocatedMatchId = randomUUID();
    const allocatedAllocationId = "expired-allocated-match-" + randomUUID();
    await pool.query(
      "INSERT INTO matchmaking_matches " +
      "(match_id, playlist, region, build_id, status, allocation_expires_at, server_instance_id, allocated_at) " +
      "VALUES ($1::uuid, 'containment', 'europe', 'psz-0.1.0', 'allocated', " +
      "clock_timestamp() - interval '2 minutes', $2::uuid, clock_timestamp() - interval '3 minutes')",
      [allocatedMatchId, serverInstanceId],
    );
    await pool.query(
      "INSERT INTO match_allocations " +
      "(allocation_request_id, account_id, match_id, server_instance_id, server_process_generation, status, expires_at) " +
      "VALUES ($1, 'allocated-match-account', $2, $3::uuid, 2, 'allocated', clock_timestamp() - interval '1 second')",
      [allocatedAllocationId, allocatedMatchId, serverInstanceId],
    );
    assert.equal(await registry.rotateAdmissionCredential(serverInstanceId, {
      rotationId: randomUUID(),
      expectedProcessGeneration: 2,
      admissionCredential: "pszproc_" + "Z".repeat(43),
    }), "busy", "an expired pre-start allocation must also block process rotation");
    const allocatedLateHeartbeat = await registry.heartbeat(
      heartbeatToken,
      "pszproc_" + "Y".repeat(43),
      { processGeneration: 2, sequence: 2, status: "ready", currentPlayers: 0 },
    );
    assert.deepEqual(allocatedLateHeartbeat, {
      status: "accepted",
      serverInstanceId,
      serverStatus: "offline",
    }, "a ready heartbeat must not release a server while its allocated match is unresolved");
    assert.equal(await registry.markTerminated(serverInstanceId), "still_in_use");

    await pool.query(
      "UPDATE matchmaking_matches SET status = 'failed', server_instance_id = NULL, allocated_at = NULL, " +
      "last_error_code = 'allocation_window_expired' WHERE match_id = $1::uuid",
      [allocatedMatchId],
    );
    const rotatedAfterAllocationRecovery = await registry.rotateAdmissionCredential(serverInstanceId, {
      rotationId: randomUUID(),
      expectedProcessGeneration: 2,
      admissionCredential: "pszproc_" + "Z".repeat(43),
    });
    assert.equal(typeof rotatedAfterAllocationRecovery, "object");
    if (typeof rotatedAfterAllocationRecovery === "string") {
      throw new Error("Expected process rotation after allocated-match recovery.");
    }
    assert.equal(rotatedAfterAllocationRecovery.processGeneration, 3);
    await pool.query("DELETE FROM match_allocations WHERE allocation_request_id = $1", [allocatedAllocationId]);
    await pool.query("DELETE FROM matchmaking_matches WHERE match_id = $1::uuid", [allocatedMatchId]);
  } finally {
    if (serverInstanceId) {
      await pool.query("DELETE FROM match_allocations WHERE allocation_request_id = $1", [allocationRequestId]).catch(() => undefined);
      await pool.query("DELETE FROM matchmaking_matches WHERE match_id = $1::uuid", [matchId]).catch(() => undefined);
      await pool.query("DELETE FROM server_instances WHERE server_instance_id = $1::uuid", [serverInstanceId]).catch(() => undefined);
    }
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
