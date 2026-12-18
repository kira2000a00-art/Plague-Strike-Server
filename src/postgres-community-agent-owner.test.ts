import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const databaseUrl = process.env.DATABASE_URL;

test("PostgreSQL Community Agent enrollment recovery and owner APIs enforce their invariants", { skip: !databaseUrl }, async () => {
  const schema = "psz_community_owner_test_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: databaseUrl, max: 2 });
  await admin.query('CREATE SCHEMA "' + schema + '"');
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 6,
    options: "-c search_path=" + schema,
  });

  try {
    for (const name of [
      "055_community_agent_control_plane.sql",
      "056_community_agent_fencing_and_rate_limits.sql",
      "067_community_agent_owner_command_rate_limit.sql",
      "068_community_agent_credential_lifecycle.sql",
      "069_community_agent_enrollment_recovery.sql",
    ]) {
      const sql = await readFile(new URL("../migrations/" + name, import.meta.url), "utf8");
      await pool.query(sql);
    }
    const store = new PostgresCommunityAgentStore(pool, { rateLimitPepper: "p".repeat(64) });
    const enrollmentPairing = store.createPairingCode();
    await store.insertPairingChallenge({
      challengeId: enrollmentPairing.challengeId,
      codeDigest: enrollmentPairing.digest,
      accountId: "enrollment-owner",
      serverLabel: "Recoverable enrollment VPS",
      expiresAt: enrollmentPairing.expiresAt,
    });
    const enrollmentKey = randomUUID();
    const enrollmentToken = "psza_" + "e".repeat(43);
    const enrollmentTokenDigest = createHash("sha256").update(enrollmentToken, "utf8").digest("hex");
    const enrollmentCodeDigest = createHash("sha256").update(enrollmentPairing.code, "utf8").digest("hex");
    const firstEnrollment = await store.redeemPairingChallenge({
      codeDigest: enrollmentCodeDigest,
      enrollmentIdempotencyKey: enrollmentKey,
      communityServerId: randomUUID(),
      credentialId: randomUUID(),
      tokenDigest: enrollmentTokenDigest,
    });
    assert.equal(firstEnrollment?.status, "enrolled");
    assert.deepEqual(await store.authenticateAgent(enrollmentToken), {
      communityServerId: firstEnrollment?.communityServerId,
      credentialId: firstEnrollment?.credentialId,
    });
    const recoveredEnrollment = await store.redeemPairingChallenge({
      codeDigest: enrollmentCodeDigest,
      enrollmentIdempotencyKey: enrollmentKey,
      communityServerId: randomUUID(),
      credentialId: randomUUID(),
      tokenDigest: enrollmentTokenDigest,
    });
    assert.equal(recoveredEnrollment?.status, "existing");
    assert.equal(recoveredEnrollment?.communityServerId, firstEnrollment?.communityServerId);
    assert.equal(recoveredEnrollment?.credentialId, firstEnrollment?.credentialId);
    const conflictingTokenRetry = await store.redeemPairingChallenge({
      codeDigest: enrollmentCodeDigest,
      enrollmentIdempotencyKey: enrollmentKey,
      communityServerId: randomUUID(),
      credentialId: randomUUID(),
      tokenDigest: createHash("sha256").update("psza_" + "f".repeat(43), "utf8").digest("hex"),
    });
    assert.equal(conflictingTokenRetry?.status, "conflict");
    const conflictingCodeRetry = await store.redeemPairingChallenge({
      codeDigest: createHash("sha256").update("pszp_" + "g".repeat(43), "utf8").digest("hex"),
      enrollmentIdempotencyKey: enrollmentKey,
      communityServerId: randomUUID(),
      credentialId: randomUUID(),
      tokenDigest: enrollmentTokenDigest,
    });
    assert.equal(conflictingCodeRetry?.status, "conflict");
    const replayWithDifferentKey = await store.redeemPairingChallenge({
      codeDigest: enrollmentCodeDigest,
      enrollmentIdempotencyKey: randomUUID(),
      communityServerId: randomUUID(),
      credentialId: randomUUID(),
      tokenDigest: enrollmentTokenDigest,
    });
    assert.equal(replayWithDifferentKey, null);
    const enrollmentRows = await pool.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM community_agent_enrollment_requests WHERE idempotency_key = $1::uuid",
      [enrollmentKey],
    );
    assert.equal(enrollmentRows.rows[0]?.count, 1);
    await assert.rejects(
      pool.query("UPDATE community_agent_enrollment_requests SET token_digest = decode(repeat('d', 64), 'hex') WHERE idempotency_key = $1::uuid", [enrollmentKey]),
      /append-only/,
    );
    await assert.rejects(
      pool.query("DELETE FROM community_agent_enrollment_requests WHERE idempotency_key = $1::uuid", [enrollmentKey]),
      /append-only/,
    );
    await assert.rejects(
      pool.query("TRUNCATE community_agent_enrollment_requests"),
      /append-only/,
    );
    await pool.query(
      "UPDATE community_agent_credentials SET revoked_at = clock_timestamp() WHERE credential_id = $1::uuid",
      [firstEnrollment?.credentialId],
    );
    const supersededEnrollmentRetry = await store.redeemPairingChallenge({
      codeDigest: enrollmentCodeDigest,
      enrollmentIdempotencyKey: enrollmentKey,
      communityServerId: randomUUID(),
      credentialId: randomUUID(),
      tokenDigest: enrollmentTokenDigest,
    });
    assert.equal(supersededEnrollmentRetry?.status, "superseded");

    const concurrentPairing = store.createPairingCode();
    await store.insertPairingChallenge({
      challengeId: concurrentPairing.challengeId,
      codeDigest: concurrentPairing.digest,
      accountId: "enrollment-owner",
      serverLabel: "Concurrent enrollment VPS",
      expiresAt: concurrentPairing.expiresAt,
    });
    const concurrentEnrollmentKey = randomUUID();
    const concurrentEnrollmentTokenDigest = createHash("sha256")
      .update("psza_" + "h".repeat(43), "utf8").digest("hex");
    const concurrentEnrollmentInputs = [0, 1].map(() => ({
      codeDigest: concurrentPairing.digest,
      enrollmentIdempotencyKey: concurrentEnrollmentKey,
      communityServerId: randomUUID(),
      credentialId: randomUUID(),
      tokenDigest: concurrentEnrollmentTokenDigest,
    }));
    const concurrentEnrollment = await Promise.all(
      concurrentEnrollmentInputs.map(input => store.redeemPairingChallenge(input)),
    );
    assert.deepEqual(
      concurrentEnrollment.map(result => result?.status).sort(),
      ["enrolled", "existing"],
    );
    assert.equal(
      concurrentEnrollment[0]?.communityServerId,
      concurrentEnrollment[1]?.communityServerId,
    );
    assert.equal(
      concurrentEnrollment[0]?.credentialId,
      concurrentEnrollment[1]?.credentialId,
    );

    const lostAckPairing = store.createPairingCode();
    await store.insertPairingChallenge({
      challengeId: lostAckPairing.challengeId,
      codeDigest: lostAckPairing.digest,
      accountId: "enrollment-owner",
      serverLabel: "Lost commit acknowledgement VPS",
      expiresAt: lostAckPairing.expiresAt,
    });
    const lostAckKey = randomUUID();
    const lostAckTokenDigest = createHash("sha256")
      .update("psza_" + "j".repeat(43), "utf8").digest("hex");
    let loseCommitAck = true;
    const uncertainPool = {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: async (query: string, values?: unknown[]) => {
            const result = await client.query(query, values as never);
            if (query === "COMMIT" && loseCommitAck) {
              loseCommitAck = false;
              throw new Error("simulated lost COMMIT acknowledgement");
            }
            return result;
          },
          release: () => client.release(),
        };
      },
      query: pool.query.bind(pool),
    } as unknown as Pool;
    const uncertainStore = new PostgresCommunityAgentStore(uncertainPool, {
      rateLimitPepper: "p".repeat(64),
    });
    await assert.rejects(
      uncertainStore.redeemPairingChallenge({
        codeDigest: lostAckPairing.digest,
        enrollmentIdempotencyKey: lostAckKey,
        communityServerId: randomUUID(),
        credentialId: randomUUID(),
        tokenDigest: lostAckTokenDigest,
      }),
      /simulated lost COMMIT acknowledgement/,
    );
    const committedEnrollment = await pool.query<{
      community_server_id: string; credential_id: string;
    }>(
      "SELECT community_server_id, credential_id FROM community_agent_enrollment_requests WHERE idempotency_key = $1::uuid",
      [lostAckKey],
    );
    assert.equal(committedEnrollment.rowCount, 1);
    const recoveredAfterLostAck = await store.redeemPairingChallenge({
      codeDigest: lostAckPairing.digest,
      enrollmentIdempotencyKey: lostAckKey,
      communityServerId: randomUUID(),
      credentialId: randomUUID(),
      tokenDigest: lostAckTokenDigest,
    });
    assert.equal(recoveredAfterLostAck?.status, "existing");
    assert.equal(recoveredAfterLostAck?.communityServerId, committedEnrollment.rows[0]?.community_server_id);
    assert.equal(recoveredAfterLostAck?.credentialId, committedEnrollment.rows[0]?.credential_id);

    const oneTimePairing = store.createPairingCode();
    await store.insertPairingChallenge({
      challengeId: oneTimePairing.challengeId,
      codeDigest: oneTimePairing.digest,
      accountId: "enrollment-owner",
      serverLabel: "Single redemption VPS",
      expiresAt: oneTimePairing.expiresAt,
    });
    const competingEnrollments = await Promise.all([0, 1].map(index =>
      store.redeemPairingChallenge({
        codeDigest: oneTimePairing.digest,
        enrollmentIdempotencyKey: randomUUID(),
        communityServerId: randomUUID(),
        credentialId: randomUUID(),
        tokenDigest: createHash("sha256")
          .update("psza_" + String(index).repeat(43), "utf8").digest("hex"),
      }),
    ));
    assert.equal(competingEnrollments.filter(result => result?.status === "enrolled").length, 1);
    assert.equal(competingEnrollments.filter(result => result === null).length, 1);

    const ownerA = "owner-a";
    const ownerB = "owner-b";
    const serverA = randomUUID();
    const serverB = randomUUID();
    const revokedServer = randomUUID();

    await pool.query(
      "INSERT INTO community_servers (community_server_id, owner_account_id, display_name) VALUES " +
      "($1::uuid, $2, 'Owner A VPS'), ($3::uuid, $4, 'Owner B VPS'), ($5::uuid, $2, 'Revoked VPS')",
      [serverA, ownerA, serverB, ownerB, revokedServer],
    );
    await pool.query(
      "UPDATE community_servers SET revoked_at = clock_timestamp() WHERE community_server_id = $1::uuid",
      [revokedServer],
    );

    const listA = await store.listOwnedServers(ownerA);
    assert.deepEqual(listA.map(server => server.communityServerId), [serverA]);
    assert.equal(await store.getOwnedServer(ownerA, serverB), null);
    assert.equal(await store.getOwnedServer(ownerA, revokedServer) !== null, true);
    assert.equal((await store.getOwnedServer(ownerA, serverA))?.displayName, "Owner A VPS");

    const ownCommand = await store.createOwnerCommand({
      accountId: ownerA,
      communityServerId: serverA,
      idempotencyKey: "owner-a-command-1",
      operation: "server.start",
    });
    assert.equal(ownCommand.status, "queued");

    await assert.rejects(
      store.createOwnerCommand({
        accountId: ownerA,
        communityServerId: serverB,
        idempotencyKey: "cross-account-command",
        operation: "server.start",
      }),
      /COMMUNITY_SERVER_NOT_FOUND/,
    );
    await assert.rejects(
      store.createOwnerCommand({
        accountId: ownerB,
        communityServerId: serverA,
        idempotencyKey: "cross-account-command-2",
        operation: "server.start",
      }),
      /COMMUNITY_SERVER_NOT_FOUND/,
    );

    assert.equal(await store.consumeRateLimit({
      scopeType: "account", scopeValue: ownerA, action: "owner_command", maxRequests: 30,
    }), true);

    await assert.rejects(
      store.revokeOwnedAgentCredential({ accountId: ownerB, communityServerId: serverA }),
      /COMMUNITY_SERVER_NOT_FOUND/,
    );
    await assert.rejects(
      store.rotateOwnedAgentCredential({
        accountId: ownerA, communityServerId: serverB,
        idempotencyKey: "cross-owner-rotation", agentCredential: "psza_" + "c".repeat(43),
      }),
      /COMMUNITY_SERVER_NOT_FOUND/,
    );

    const token1 = "psza_" + Buffer.from(randomUUID().replaceAll("-", "").padEnd(64, "a"), "hex").toString("base64url").slice(0, 43);
    const token2 = "psza_" + Buffer.from(randomUUID().replaceAll("-", "").padEnd(64, "b"), "hex").toString("base64url").slice(0, 43);
    const rotation1 = await store.rotateOwnedAgentCredential({
      accountId: ownerA, communityServerId: serverA,
      idempotencyKey: "rotation-001", agentCredential: token1,
    });
    assert.equal(rotation1.status, "rotated");
    const retryRotation = await store.rotateOwnedAgentCredential({
      accountId: ownerA, communityServerId: serverA,
      idempotencyKey: "rotation-001", agentCredential: token1,
    });
    assert.equal(retryRotation.status, "existing");
    const conflictingRetry = await store.rotateOwnedAgentCredential({
      accountId: ownerA, communityServerId: serverA,
      idempotencyKey: "rotation-001", agentCredential: token2,
    });
    assert.equal(conflictingRetry.status, "conflict");

    const commandBeforeRotation = await store.createOwnerCommand({
      accountId: ownerA, communityServerId: serverA,
      idempotencyKey: "queued-before-rotation", operation: "server.start",
    });
    assert.equal(commandBeforeRotation.status, "queued");
    const rotation2 = await store.rotateOwnedAgentCredential({
      accountId: ownerA, communityServerId: serverA,
      idempotencyKey: "rotation-002", agentCredential: token2,
    });
    assert.equal(rotation2.status, "rotated");
    assert.equal(rotation2.cancelledCommands, 1);
    const supersededRetry = await store.rotateOwnedAgentCredential({
      accountId: ownerA, communityServerId: serverA,
      idempotencyKey: "rotation-001", agentCredential: token1,
    });
    assert.equal(supersededRetry.status, "superseded");
    const oldCredentialAck = await store.acknowledgeCommand({
      identity: { communityServerId: serverA, credentialId: rotation1.credentialId! },
      processGeneration: randomUUID(), commandId: commandBeforeRotation.commandId,
      accepted: true,
    });
    assert.equal(oldCredentialAck, "not_found");
    const cancelledByRotation = await pool.query<{ status: string; result_code: string }>(
      "SELECT status, result_code FROM community_server_commands WHERE command_id = $1::uuid",
      [commandBeforeRotation.commandId],
    );
    assert.deepEqual(cancelledByRotation.rows[0], { status: "cancelled", result_code: "credential_revoked" });
    assert.equal((await store.getOwnedServer(ownerA, serverA))?.credentialStatus, "active");

    const commandBeforeRevoke = await store.createOwnerCommand({
      accountId: ownerA, communityServerId: serverA,
      idempotencyKey: "queued-before-revoke", operation: "server.start",
    });
    assert.equal(commandBeforeRevoke.status, "queued");
    const processGeneration = randomUUID();
    await pool.query(
      "UPDATE community_servers SET process_generation = $2::uuid WHERE community_server_id = $1::uuid",
      [serverA, processGeneration],
    );
    const delivered = await store.pollCommand(
      { communityServerId: serverA, credentialId: rotation2.credentialId! }, processGeneration,
    );
    assert.equal(delivered && typeof delivered === "object" ? delivered.commandId : null, commandBeforeRevoke.commandId);
    const [ackDuringRevoke, revoked] = await Promise.all([
      store.acknowledgeCommand({
        identity: { communityServerId: serverA, credentialId: rotation2.credentialId! },
        processGeneration, commandId: commandBeforeRevoke.commandId, accepted: true,
      }),
      store.revokeOwnedAgentCredential({ accountId: ownerA, communityServerId: serverA }),
    ]);
    assert.ok(ackDuringRevoke === "updated" || ackDuringRevoke === "not_found");
    assert.equal(revoked.status, "revoked");
    assert.equal(revoked.cancelledCommands, 1);
    const repeatedRevoke = await store.revokeOwnedAgentCredential({ accountId: ownerA, communityServerId: serverA });
    assert.equal(repeatedRevoke.status, "already_revoked");
    assert.equal(await store.authenticateAgent(token2), null);
    const revokedCredentialResult = await store.reportCommandResult({
      identity: { communityServerId: serverA, credentialId: rotation2.credentialId! },
      processGeneration: randomUUID(), commandId: commandBeforeRevoke.commandId,
      state: "succeeded",
    });
    assert.equal(revokedCredentialResult, "not_found");
    assert.equal((await store.getOwnedServer(ownerA, serverA))?.credentialStatus, "revoked");
    const cancelledByRevoke = await pool.query<{ status: string; result_code: string }>(
      "SELECT status, result_code FROM community_server_commands WHERE command_id = $1::uuid",
      [commandBeforeRevoke.commandId],
    );
    assert.deepEqual(cancelledByRevoke.rows[0], { status: "cancelled", result_code: "credential_revoked" });
    const activeCredentials = await pool.query(
      "SELECT credential_id FROM community_agent_credentials WHERE community_server_id = $1::uuid AND revoked_at IS NULL",
      [serverA],
    );
    assert.equal(activeCredentials.rowCount, 0);
    const rotationRows = await pool.query(
      "SELECT count(*)::integer AS count FROM community_agent_credential_rotation_requests WHERE community_server_id = $1::uuid",
      [serverA],
    );
    assert.equal(rotationRows.rows[0]?.count, 2);
    const credentialAudit = await pool.query<{ event_type: string; count: number }>(
      "SELECT event_type, count(*)::integer AS count FROM community_server_audit_events " +
      "WHERE community_server_id = $1::uuid AND event_type IN ('agent.credential.rotated','agent.credential.revoked','command.cancelled') " +
      "GROUP BY event_type ORDER BY event_type",
      [serverA],
    );
    assert.deepEqual(credentialAudit.rows, [
      { event_type: "agent.credential.revoked", count: 1 },
      { event_type: "agent.credential.rotated", count: 2 },
      { event_type: "command.cancelled", count: 2 },
    ]);
    await assert.rejects(
      pool.query("UPDATE community_server_audit_events SET event_type = 'tampered.event' WHERE community_server_id = $1::uuid", [serverA]),
      /append-only/,
    );
    await assert.rejects(
      pool.query("DELETE FROM community_server_audit_events WHERE community_server_id = $1::uuid", [serverA]),
      /append-only/,
    );

    await assert.rejects(
      pool.query("TRUNCATE community_server_audit_events"),
      /append-only/,
    );

    const concurrentServer = randomUUID();
    await pool.query(
      "INSERT INTO community_servers (community_server_id, owner_account_id, display_name) VALUES ($1::uuid, $2, 'Concurrent rotation VPS')",
      [concurrentServer, ownerA],
    );
    const concurrentTokenA = "psza_" + Buffer.from(randomUUID().replaceAll("-", "").padEnd(64, "c"), "hex").toString("base64url").slice(0, 43);
    const concurrentTokenB = "psza_" + Buffer.from(randomUUID().replaceAll("-", "").padEnd(64, "d"), "hex").toString("base64url").slice(0, 43);
    const concurrentRotations = await Promise.all([
      store.rotateOwnedAgentCredential({
        accountId: ownerA, communityServerId: concurrentServer,
        idempotencyKey: "concurrent-rotation-a", agentCredential: concurrentTokenA,
      }),
      store.rotateOwnedAgentCredential({
        accountId: ownerA, communityServerId: concurrentServer,
        idempotencyKey: "concurrent-rotation-b", agentCredential: concurrentTokenB,
      }),
    ]);
    assert.deepEqual(concurrentRotations.map(result => result.status).sort(), ["rotated", "rotated"]);
    const concurrentActive = await pool.query<{ credential_id: string }>(
      "SELECT credential_id FROM community_agent_credentials WHERE community_server_id = $1::uuid AND revoked_at IS NULL",
      [concurrentServer],
    );
    assert.equal(concurrentActive.rowCount, 1);
    const concurrentHistory = await pool.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM community_agent_credentials WHERE community_server_id = $1::uuid",
      [concurrentServer],
    );
    assert.equal(concurrentHistory.rows[0]?.count, 2);

    const resultRaceServer = randomUUID();
    await pool.query(
      "INSERT INTO community_servers (community_server_id, owner_account_id, display_name) VALUES ($1::uuid, $2, 'Concurrent result revoke VPS')",
      [resultRaceServer, ownerA],
    );
    const resultRaceToken = "psza_" + "r".repeat(43);
    const resultRaceCredential = await store.rotateOwnedAgentCredential({
      accountId: ownerA,
      communityServerId: resultRaceServer,
      idempotencyKey: "result-revoke-race",
      agentCredential: resultRaceToken,
    });
    assert.equal(resultRaceCredential.status, "rotated");
    const resultRaceGeneration = randomUUID();
    await pool.query(
      "UPDATE community_servers SET process_generation = $2::uuid WHERE community_server_id = $1::uuid",
      [resultRaceServer, resultRaceGeneration],
    );
    const resultRaceCommand = await store.createOwnerCommand({
      accountId: ownerA,
      communityServerId: resultRaceServer,
      idempotencyKey: "result-revoke-race-command",
      operation: "server.start",
    });
    const resultRaceDelivery = await store.pollCommand(
      { communityServerId: resultRaceServer, credentialId: resultRaceCredential.credentialId! },
      resultRaceGeneration,
    );
    assert.equal(
      resultRaceDelivery && typeof resultRaceDelivery === "object" ? resultRaceDelivery.commandId : null,
      resultRaceCommand.commandId,
    );
    assert.equal(await store.acknowledgeCommand({
      identity: { communityServerId: resultRaceServer, credentialId: resultRaceCredential.credentialId! },
      processGeneration: resultRaceGeneration,
      commandId: resultRaceCommand.commandId,
      accepted: true,
    }), "updated");
    const [resultDuringRevoke, revokeDuringResult] = await Promise.all([
      store.reportCommandResult({
        identity: { communityServerId: resultRaceServer, credentialId: resultRaceCredential.credentialId! },
        processGeneration: resultRaceGeneration,
        commandId: resultRaceCommand.commandId,
        state: "running",
      }),
      store.revokeOwnedAgentCredential({
        accountId: ownerA,
        communityServerId: resultRaceServer,
      }),
    ]);
    assert.ok(resultDuringRevoke === "updated" || resultDuringRevoke === "not_found");
    assert.equal(revokeDuringResult.status, "revoked");
    assert.equal(revokeDuringResult.cancelledCommands, 1);
  } finally {
    await pool.end();
    await admin.query('DROP SCHEMA "' + schema + '" CASCADE');
    await admin.end();
  }
});
