import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import type { Pool } from "pg";
import { PostgresServerCredentialRotationOperationWorkerStore } from "./postgres-server-credential-rotation-operation-worker-store.js";
import type { CredentialRotationReceiptAction } from "./server-credential-rotation-helper-receipt.js";
import { createCredentialRotationDeliveryEnvelope } from "./server-credential-rotation-delivery-envelope.js";
import { createAdmissionCredentialCandidate, protectCredentialCandidate } from "./server-credential-rotation-protector.js";

const row = {
  operation_id: "3f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10",
  server_instance_id: "4f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10",
  expected_process_generation: "9007199254740993",
  target_process_generation: "9007199254740994",
  phase: "prepared" as const,
  attempts: 2,
  locked_by: "5f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10",
  lease_epoch: "9007199254740995",
  admission_credential_hash: "a".repeat(64),
  candidate_ciphertext: Buffer.alloc(64, 1),
  wrapped_dek: Buffer.alloc(60, 2),
  encryption_key_id: "rotation-kek-2026-01",
  encryption_version: 1,
  recipient_helper_key_id: "helper-hpke-2026-01",
  recipient_public_key: Buffer.alloc(32, 3),
  recipient_key_status: "active" as const,
  helper_signing_key_id: "helper-ed25519-2026-01",
  receipt_public_key: Buffer.alloc(32, 4),
  receipt_key_status: "active" as const,
};

test("operation claim uses SKIP LOCKED, increments lease epoch and preserves BIGINT precision", async () => {
  let sql = "";
  let values: unknown[] = [];
  const pool = {
    query: async (query: string, params: unknown[]) => {
      sql = query; values = params;
      return { rows: [row] };
    },
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const claimed = await store.claim({
    workerId: "6f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10",
    limit: 3, leaseSeconds: 60, maxAttempts: 9,
  });
  assert.match(sql, /FOR UPDATE SKIP LOCKED/);
  assert.match(sql, /lease_epoch = operation\.lease_epoch \+ 1/);
  assert.match(sql, /locked_by = gen_random_uuid\(\)/);
  assert.deepEqual(values, [
    3, "6f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10", 60, 9,
  ]);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].expectedProcessGeneration, 9007199254740993n);
  assert.equal(claimed[0].targetProcessGeneration, 9007199254740994n);
  assert.equal(claimed[0].leaseEpoch, 9007199254740995n);
  assert.equal(claimed[0].recipientHpkePublicKey.length, 32);
  assert.equal(claimed[0].helperReceiptPublicKey.length, 32);
  assert.equal(claimed[0].candidateCiphertext.length, 64);
});

test("operation claim rejects invalid bounds before touching PostgreSQL", async () => {
  let called = false;
  const pool = {
    query: async () => { called = true; return { rows: [] }; },
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  await assert.rejects(() => store.claim({
    workerId: "not-a-uuid", limit: 1, leaseSeconds: 60, maxAttempts: 9,
  }));
  await assert.rejects(() => store.claim({
    workerId: "6f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10",
    limit: 26, leaseSeconds: 60, maxAttempts: 9,
  }));
  assert.equal(called, false);
});

const OP = "3f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10";
const SERVER = "4f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10";
const WORKER = "6f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10";
const LEASE = "5f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10";
const BACKEND_KEY_ID = "backend-ed25519-test";
const HELPER_KEY_ID = "helper-hpke-test";
const NOW = 1_800_000_000;

function makeEnvelope(signingKeys?: { privatePem: string; publicPem: string }) {
  const recipient = generateKeyPairSync("x25519");
  const recipientRaw = Buffer.from(recipient.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
  const backend = signingKeys ? undefined : generateKeyPairSync("ed25519");
  const privatePem = signingKeys?.privatePem ?? backend!.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const publicPem = signingKeys?.publicPem ?? backend!.publicKey.export({ format: "pem", type: "spki" }).toString();
  const kek = Buffer.alloc(32, 0x5a);
  const candidate = createAdmissionCredentialCandidate();
  const protectedCandidate = protectCredentialCandidate({
    credential: candidate, operationId: OP, serverInstanceId: SERVER,
    targetGeneration: 8, operationalKek: kek,
  });
  const sealed = createCredentialRotationDeliveryEnvelope({
    operationId: OP, serverInstanceId: SERVER, expectedProcessGeneration: 7n,
    targetProcessGeneration: 8n, issuedAtUnixSeconds: NOW - 5,
    expiresAtUnixSeconds: NOW + 120, nowUnixSeconds: NOW,
    recipientHelperKeyId: HELPER_KEY_ID, recipientHpkePublicKey: recipientRaw,
    backendSigningKeyId: BACKEND_KEY_ID, backendSigningPrivateKeyPem: privatePem,
    operationalKek: kek, wrappedDek: protectedCandidate.wrappedDek,
    candidateCiphertext: protectedCandidate.candidateCiphertext,
    expectedCredentialHash: protectedCandidate.credentialHash,
  });
  kek.fill(0);
  return { ...sealed, privatePem, publicPem };
}

function leaseInput(envelope: Buffer, publicPem: string) {
  return {
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n,
    envelope, backendSigningPublicKeyPem: publicPem,
    expectedBackendSigningKeyId: BACKEND_KEY_ID,
    nowUnixSeconds: NOW,
  };
}

test("PSZH persistence validates signature and stores exact bytes behind the full live lease fence", async () => {
  const fixture = makeEnvelope();
  let calls = 0;
  let updateSql = "";
  let updateValues: unknown[] = [];
  const pool = {
    query: async (sql: string, values: unknown[] = []) => {
      calls++;
      if (sql.startsWith("SELECT server_instance_id")) return { rows: [{ server_instance_id: SERVER, expected_process_generation: "7", recipient_helper_key_id: HELPER_KEY_ID }] };
      updateSql = sql; updateValues = values;
      return { rows: [{
        operation_id: OP, delivery_envelope: fixture.envelope,
        delivery_envelope_sha256: fixture.envelopeDigest,
        delivery_envelope_issued_at_unix_seconds: String(NOW - 5),
        delivery_envelope_expires_at_unix_seconds: String(NOW + 120),
        backend_signing_key_id: BACKEND_KEY_ID,
      }] };
    },
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const result = await store.persistEnvelope(leaseInput(fixture.envelope, fixture.publicPem));
  assert.equal(result.alreadyPersisted, false);
  assert.deepEqual(result.envelope, fixture.envelope);
  assert.equal(result.envelopeSha256, fixture.envelopeDigest);
  assert.match(updateSql, /worker_id = \$3::uuid/);
  assert.match(updateSql, /locked_by = \$4::uuid/);
  assert.match(updateSql, /lease_epoch = \$5::bigint/);
  assert.match(updateSql, /locked_until > clock_timestamp\(\)/);
  assert.match(updateSql, /delivery_envelope IS NULL/);
  assert.match(updateSql, /hpke\.key_purpose = 'hpke_x25519' AND hpke\.status = 'active'/);
  assert.match(updateSql, /receipt\.key_purpose = 'receipt_ed25519' AND receipt\.status = 'active'/);
  assert.deepEqual(updateValues.slice(0, 5), [OP, SERVER, WORKER, LEASE, "4"]);
  assert.equal(calls, 2);
});

test("PSZH persistence accepts byte-identical retry only under the same live lease and rejects conflicts", async () => {
  const fixture = makeEnvelope();
  let fallbackSelect = "";
  const stored = {
    operation_id: OP, server_instance_id: SERVER, phase: "prepared",
    delivery_envelope: fixture.envelope, delivery_envelope_sha256: fixture.envelopeDigest,
    delivery_envelope_issued_at_unix_seconds: String(NOW - 5),
    delivery_envelope_expires_at_unix_seconds: String(NOW + 120),
    backend_signing_key_id: BACKEND_KEY_ID,
  };
  const pool = {
    query: async (sql: string) => {
      if (sql.startsWith("SELECT server_instance_id")) return { rows: [{ server_instance_id: SERVER, expected_process_generation: "7", recipient_helper_key_id: HELPER_KEY_ID }] };
      if (sql.startsWith("UPDATE")) return { rows: [] };
      fallbackSelect = sql;
      return { rows: [stored] };
    },
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const retry = await store.persistEnvelope(leaseInput(fixture.envelope, fixture.publicPem));
  assert.equal(retry.alreadyPersisted, true);
  assert.deepEqual(retry.envelope, fixture.envelope);
  assert.match(fallbackSelect, /worker_id = \$3::uuid/);
  assert.match(fallbackSelect, /locked_by = \$4::uuid/);
  assert.match(fallbackSelect, /lease_epoch = \$5::bigint/);
  assert.match(fallbackSelect, /locked_until > clock_timestamp\(\)/);

  const replacement = makeEnvelope({ privatePem: fixture.privatePem, publicPem: fixture.publicPem });
  await assert.rejects(() => store.persistEnvelope(leaseInput(replacement.envelope, fixture.publicPem)),
    /lease lost or immutable-envelope conflict/);

  const noEnvelopePool = {
    query: async (sql: string) => {
      if (sql.startsWith("SELECT server_instance_id")) return { rows: [{ server_instance_id: SERVER, expected_process_generation: "7", recipient_helper_key_id: HELPER_KEY_ID }] };
      if (sql.startsWith("UPDATE")) return { rows: [] };
      return { rows: [{ ...stored, delivery_envelope: null, delivery_envelope_sha256: null }] };
    },
  } as unknown as Pool;
  const noEnvelopeStore = new PostgresServerCredentialRotationOperationWorkerStore(noEnvelopePool);
  await assert.rejects(() => noEnvelopeStore.persistEnvelope(leaseInput(fixture.envelope, fixture.publicPem)),
    /lease lost or immutable-envelope conflict/);
});

test("PSZH persistence rejects invalid signature before attempting the database write", async () => {
  const fixture = makeEnvelope();
  const tampered = Buffer.from(fixture.envelope);
  tampered[24] ^= 1;
  let updateAttempted = false;
  const pool = {
    query: async (sql: string) => {
      if (sql.startsWith("SELECT server_instance_id")) return { rows: [{ server_instance_id: SERVER, expected_process_generation: "7", recipient_helper_key_id: HELPER_KEY_ID }] };
      updateAttempted = true;
      return { rows: [] };
    },
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  await assert.rejects(() => store.persistEnvelope(leaseInput(tampered, fixture.publicPem)));
  assert.equal(updateAttempted, false);
});


const RECEIPT_KEY_ID = "helper-ed25519-receipt";
const RECEIPT_DOMAIN = Buffer.from("psz-credential-rotation-helper-receipt-signature-v1\0", "ascii");
const receiptKeys = generateKeyPairSync("ed25519");
const receiptPublicRaw = Buffer.from(receiptKeys.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
function receiptU16(value: number): Buffer { const b = Buffer.alloc(2); b.writeUInt16BE(value); return b; }
function receiptU64(value: bigint): Buffer { const b = Buffer.alloc(8); b.writeBigUInt64BE(value); return b; }
function receiptId(value: string): Buffer { const b = Buffer.from(value, "ascii"); return Buffer.concat([receiptU16(b.length), b]); }
function makeHelperReceipt(action: CredentialRotationReceiptAction, sequence: bigint, actionDigest: string): Buffer {
  const actionCode = { process_fenced: 1, secrets_staged: 2, credential_activated: 3, start_requested: 4 }[action];
  const unsigned = Buffer.concat([
    Buffer.from("PSZR", "ascii"), receiptU16(1), Buffer.from([actionCode, 0]), receiptU16(0),
    receiptU64(BigInt(NOW - 5)), receiptU64(sequence), receiptU64(7n), receiptU64(8n), receiptU64(7n),
    Buffer.from(OP.replaceAll("-", ""), "hex"), Buffer.from(SERVER.replaceAll("-", ""), "hex"),
    Buffer.from(actionDigest, "hex"), receiptId(`receipt-${sequence}`), receiptId(RECEIPT_KEY_ID),
  ]);
  return Buffer.concat([unsigned, sign(null, Buffer.concat([RECEIPT_DOMAIN, unsigned]), receiptKeys.privateKey)]);
}
function receiptState(overrides: Record<string, unknown> = {}) {
  return {
    server_instance_id: SERVER, expected_process_generation: "7", target_process_generation: "8",
    phase: "prepared", delivery_envelope_sha256: "a".repeat(64),
    helper_signing_key_id: RECEIPT_KEY_ID, helper_receipt_public_key: receiptPublicRaw,
    helper_receipt_key_status: "active",
    process_fenced_receipt_id: null, process_fenced_receipt_digest: null, process_fenced_receipt_sequence: null,
    secrets_staged_receipt_id: null, secrets_staged_receipt_digest: null, secrets_staged_receipt_sequence: null,
    credential_activated_receipt_id: null, credential_activated_receipt_digest: null, credential_activated_receipt_sequence: null,
    start_requested_receipt_id: null, start_requested_receipt_digest: null, start_requested_receipt_sequence: null,
    ...overrides,
  };
}
function receiptLeaseInput(action: CredentialRotationReceiptAction, receipt: Buffer) {
  return { operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n, action, receipt, nowUnixSeconds: NOW };
}

test("PSZR process-fenced receipt is verified and phase plus receipt metadata persist atomically under the live lease", async () => {
  const receipt = makeHelperReceipt("process_fenced", 1n, "0".repeat(64));
  let updateSql = "";
  let updateValues: unknown[] = [];
  const pool = {
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.startsWith("SELECT operation.server_instance_id")) return { rows: [receiptState()] };
      if (sql.startsWith("UPDATE")) { updateSql = sql; updateValues = values; return { rows: [{ phase: "process_fenced" }] }; }
      return { rows: [] };
    },
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const result = await store.persistReceipt(receiptLeaseInput("process_fenced", receipt));
  assert.equal(result.phase, "process_fenced");
  assert.equal(result.alreadyPersisted, false);
  assert.equal(result.receiptId, "receipt-1");
  assert.equal(result.receiptDigest, createHash("sha256").update(receipt).digest("hex"));
  assert.match(updateSql, /phase = \$6/);
  assert.match(updateSql, /process_fenced_receipt_id = \$7/);
  assert.match(updateSql, /worker_id = \$2::uuid/);
  assert.match(updateSql, /locked_by = \$3::uuid/);
  assert.match(updateSql, /lease_epoch = \$4::bigint/);
  assert.match(updateSql, /locked_until > clock_timestamp\(\)/);
  assert.match(updateSql, /key_row.status = 'active'/);
  assert.deepEqual(updateValues.slice(0, 6), [OP, WORKER, LEASE, "4", "prepared", "process_fenced"]);
  assert.equal(updateValues[8], "1");
});

test("PSZR staged receipt binds the immutable envelope digest and requires the previous sequence", async () => {
  const receipt = makeHelperReceipt("secrets_staged", 2n, "a".repeat(64));
  let updateSql = "";
  let updateValues: unknown[] = [];
  const pool = {
    query: async (sql: string, values: unknown[] = []) => {
      if (sql.startsWith("SELECT operation.server_instance_id")) return {
        rows: [receiptState({ phase: "process_fenced", process_fenced_receipt_id: "receipt-1",
          process_fenced_receipt_digest: "b".repeat(64), process_fenced_receipt_sequence: "1" })],
      };
      if (sql.startsWith("UPDATE")) { updateSql = sql; updateValues = values; return { rows: [{ phase: "secrets_staged" }] }; }
      return { rows: [] };
    },
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const result = await store.persistReceipt(receiptLeaseInput("secrets_staged", receipt));
  assert.equal(result.phase, "secrets_staged");
  assert.match(updateSql, /secrets_staged_receipt_id = \$7/);
  assert.match(updateSql, /process_fenced_receipt_sequence = \$10::bigint/);
  assert.equal(updateValues[9], "1");
});

test("PSZR receipt persistence recognizes the exact previously verified receipt without advancing twice", async () => {
  const receipt = makeHelperReceipt("process_fenced", 1n, "0".repeat(64));
  const digest = createHash("sha256").update(receipt).digest("hex");
  let updateAttempted = false;
  const pool = {
    query: async (sql: string) => {
      if (sql.startsWith("SELECT operation.server_instance_id")) return {
        rows: [receiptState({ phase: "process_fenced", process_fenced_receipt_id: "receipt-1",
          process_fenced_receipt_digest: digest, process_fenced_receipt_sequence: "1" })],
      };
      if (sql.startsWith("UPDATE")) updateAttempted = true;
      return { rows: [] };
    },
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const result = await store.persistReceipt(receiptLeaseInput("process_fenced", receipt));
  assert.equal(result.alreadyPersisted, true);
  assert.equal(result.phase, "process_fenced");
  assert.equal(updateAttempted, false);
});

test("PSZR invalid signatures and stale leases cannot advance the durable operation phase", async () => {
  const valid = makeHelperReceipt("process_fenced", 1n, "0".repeat(64));
  const tampered = Buffer.from(valid); tampered[20] ^= 1;
  let updateAttempted = false;
  const pool = {
    query: async (sql: string) => {
      if (sql.startsWith("SELECT operation.server_instance_id")) return { rows: [receiptState()] };
      if (sql.startsWith("UPDATE")) updateAttempted = true;
      return { rows: [] };
    },
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  await assert.rejects(() => store.persistReceipt(receiptLeaseInput("process_fenced", tampered)));
  assert.equal(updateAttempted, false);

  const stalePool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  const staleStore = new PostgresServerCredentialRotationOperationWorkerStore(stalePool);
  await assert.rejects(() => staleStore.persistReceipt(receiptLeaseInput("process_fenced", valid)), /lease lost/);
});


test("registry commit atomically updates the server digest/generation and operation phase under the same lease", async () => {
  const statements: string[] = [];
  const operation = {
    server_instance_id: SERVER, expected_process_generation: "7", target_process_generation: "8",
    admission_credential_hash: "d".repeat(64), phase: "secrets_staged", status: "processing",
    helper_signing_key_id: RECEIPT_KEY_ID,
  };
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: null };
      if (sql.startsWith("SELECT server_instance_id, expected_process_generation")) return { rows: [operation], rowCount: 1 };
      if (sql.startsWith("SELECT status, process_generation")) return {
        rows: [{ status: "offline", process_generation: "7", admission_credential_hash: "c".repeat(64), current_players: 0 }],
        rowCount: 1,
      };
      if (sql.startsWith("SELECT status FROM server_credential_helper_keys")) return { rows: [{ status: "active" }], rowCount: 1 };
      if (sql.startsWith("SELECT EXISTS")) return { rows: [{ managed: false, ready: false }], rowCount: 1 };
      if (sql.startsWith("SELECT (SELECT COUNT(*)")) return {
        rows: [{ active_allocations: 0, active_reservations: 0, unresolved_matches: 0 }], rowCount: 1,
      };
      if (sql.startsWith("UPDATE server_instances")) return { rows: [], rowCount: 1 };
      if (sql.startsWith("UPDATE server_credential_rotation_operations")) return { rows: [], rowCount: 1 };
      throw new Error("Unexpected registry commit SQL: " + sql);
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const result = await store.commitRegistry({
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n,
  });
  assert.deepEqual(result, {
    operationId: OP, serverInstanceId: SERVER, processGeneration: 8n, alreadyCommitted: false,
  });
  assert.equal(statements[0], "BEGIN");
  assert.equal(statements.at(-1), "COMMIT");
  assert.ok(statements.indexOf("UPDATE server_instances SET process_generation = $2::bigint, admission_credential_hash = $3, heartbeat_sequence = 0, admission_credential_issued_at = clock_timestamp(), updated_at = clock_timestamp() WHERE server_instance_id = $1::uuid AND process_generation = $4::bigint") <
    statements.findIndex(sql => sql.startsWith("UPDATE server_credential_rotation_operations")));
  assert.match(statements.find(sql => sql.startsWith("SELECT server_instance_id, expected_process_generation")) ?? "", /locked_by = \$3::uuid/);
  assert.match(statements.find(sql => sql.startsWith("SELECT status FROM server_credential_helper_keys")) ?? "", /FOR SHARE/);
});

test("registry commit is idempotent after the registry transaction committed but its response was lost", async () => {
  const statements: string[] = [];
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: null };
      if (sql.startsWith("SELECT server_instance_id, expected_process_generation")) return {
        rows: [{
          server_instance_id: SERVER, expected_process_generation: "7", target_process_generation: "8",
          admission_credential_hash: "d".repeat(64), phase: "registry_committed", status: "processing",
          helper_signing_key_id: RECEIPT_KEY_ID,
        }], rowCount: 1,
      };
      if (sql.startsWith("SELECT status, process_generation")) return {
        rows: [{ status: "offline", process_generation: "8", admission_credential_hash: "d".repeat(64), current_players: 0 }],
        rowCount: 1,
      };
      throw new Error("Idempotent registry commit must not execute writes: " + sql);
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const result = await store.commitRegistry({
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n,
  });
  assert.equal(result.alreadyCommitted, true);
  assert.equal(result.processGeneration, 8n);
  assert.equal(statements.at(-1), "COMMIT");
  assert.equal(statements.some(sql => sql.startsWith("UPDATE")), false);
});

test("registry commit rolls back without changing registry when the target server is busy", async () => {
  const statements: string[] = [];
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: null };
      if (sql.startsWith("SELECT server_instance_id, expected_process_generation")) return {
        rows: [{
          server_instance_id: SERVER, expected_process_generation: "7", target_process_generation: "8",
          admission_credential_hash: "d".repeat(64), phase: "secrets_staged", status: "processing",
          helper_signing_key_id: RECEIPT_KEY_ID,
        }], rowCount: 1,
      };
      if (sql.startsWith("SELECT status, process_generation")) return {
        rows: [{ status: "offline", process_generation: "7", admission_credential_hash: "c".repeat(64), current_players: 2 }],
        rowCount: 1,
      };
      throw new Error("Busy server must stop before any registry write: " + sql);
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  await assert.rejects(() => store.commitRegistry({
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n,
  }), /server is busy/);
  assert.equal(statements.at(-1), "ROLLBACK");
  assert.equal(statements.some(sql => sql.startsWith("UPDATE")), false);
});


test("PSZH reload returns the byte-identical persisted envelope under the replacement worker lease", async () => {
  const fixture = makeEnvelope();
  const digest = createHash("sha256").update(fixture.envelope).digest("hex");
  let sql = "";
  let values: unknown[] = [];
  const pool = {
    query: async (query: string, params: unknown[]) => {
      sql = query; values = params;
      return { rows: [{
        operation_id: OP, server_instance_id: SERVER,
        expected_process_generation: "7", target_process_generation: "8",
        recipient_helper_key_id: HELPER_KEY_ID, phase: "process_fenced",
        delivery_envelope: Buffer.from(fixture.envelope),
        delivery_envelope_sha256: digest,
        delivery_envelope_issued_at_unix_seconds: String(NOW - 5),
        delivery_envelope_expires_at_unix_seconds: String(NOW + 120),
        backend_signing_key_id: BACKEND_KEY_ID,
      }] };
    },
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const loaded = await store.loadEnvelope({
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 9n,
  });
  assert.equal(loaded.alreadyPersisted, true);
  assert.deepEqual(loaded.envelope, fixture.envelope);
  assert.equal(loaded.envelopeSha256, digest);
  assert.equal(loaded.issuedAtUnixSeconds, BigInt(NOW - 5));
  assert.equal(loaded.expiresAtUnixSeconds, BigInt(NOW + 120));
  assert.match(sql, /worker_id = \$2::uuid/);
  assert.match(sql, /locked_by = \$3::uuid/);
  assert.match(sql, /lease_epoch = \$4::bigint/);
  assert.match(sql, /locked_until > clock_timestamp\(\)/);
  assert.deepEqual(values, [OP, WORKER, LEASE, "9"]);
});

test("PSZH reload rejects persisted bytes whose SHA-256 no longer matches immutable metadata", async () => {
  const fixture = makeEnvelope();
  const originalDigest = createHash("sha256").update(fixture.envelope).digest("hex");
  const altered = Buffer.from(fixture.envelope);
  altered[altered.length - 1] ^= 1;
  const pool = {
    query: async () => ({ rows: [{
      operation_id: OP, server_instance_id: SERVER,
      expected_process_generation: "7", target_process_generation: "8",
      recipient_helper_key_id: HELPER_KEY_ID, phase: "process_fenced",
      delivery_envelope: altered, delivery_envelope_sha256: originalDigest,
      delivery_envelope_issued_at_unix_seconds: String(NOW - 5),
      delivery_envelope_expires_at_unix_seconds: String(NOW + 120),
      backend_signing_key_id: BACKEND_KEY_ID,
    }] }),
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  await assert.rejects(() => store.loadEnvelope({
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 9n,
  }), /immutable digest or operation binding/);
});

test("PSZH reload rejects a missing or stale worker lease without returning envelope bytes", async () => {
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  await assert.rejects(() => store.loadEnvelope({
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 9n,
  }), /unavailable under the current worker lease/);
});



test("operation failure settlement schedules a fenced retry and releases the current lease", async () => {
  let sql = "";
  let values: unknown[] = [];
  const pool = {
    query: async (query: string, params: unknown[]) => {
      sql = query; values = params;
      return { rows: [{ status: "retry_scheduled" }] };
    },
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const outcome = await store.settleFailure({
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n,
    errorCode: "helper_transport_failed", retryable: true, retryDelaySeconds: 30, maxAttempts: 12,
  });
  assert.equal(outcome, "retry_scheduled");
  assert.match(sql, /status = 'processing'/);
  assert.match(sql, /worker_id = \$2::uuid/);
  assert.match(sql, /locked_by = \$3::uuid/);
  assert.match(sql, /lease_epoch = \$4::bigint/);
  assert.match(sql, /locked_until > clock_timestamp\(\)/);
  assert.match(sql, /failure_attempts = failure_attempts \+ 1/);
  assert.match(sql, /delivery_envelope IS NULL/);
  assert.match(sql, /worker_id = NULL, locked_by = NULL, locked_until = NULL/);
  assert.deepEqual(values, [OP, WORKER, LEASE, "4", true, 12, 30, "helper_transport_failed"]);
});

test("operation failure settlement distinguishes safe pre-envelope dead-letter from post-envelope recovery", async () => {
  const outcomes = ["dead_letter", "recovery_required"] as const;
  const returned: string[] = [];
  for (const status of outcomes) {
    const pool = {
      query: async () => ({ rows: [{ status }] }),
    } as unknown as Pool;
    const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
    returned.push(await store.settleFailure({
      operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n,
      errorCode: "receipt_signature_invalid", retryable: false, retryDelaySeconds: 30, maxAttempts: 12,
    }));
  }
  assert.deepEqual(returned, ["dead_letter", "recovery_required"]);
});

test("operation failure settlement reports lease loss without changing an operation", async () => {
  let sql = "";
  const pool = {
    query: async (query: string) => { sql = query; return { rows: [] }; },
  } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const outcome = await store.settleFailure({
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n,
    errorCode: "helper_timeout", retryable: true, retryDelaySeconds: 30, maxAttempts: 12,
  });
  assert.equal(outcome, "lease_lost");
  assert.match(sql, /locked_until > clock_timestamp\(\)/);
});


test("Helper inspection persistence locks registry before operation and stores a hashed exact-generation observation", async () => {
  const statements: string[] = [];
  const values: unknown[][] = [];
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      statements.push(sql); values.push(params);
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: null };
      if (sql.startsWith("SELECT server_instance_id FROM server_credential_rotation_operations")) {
        return { rows: [{ server_instance_id: SERVER }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT process_generation, heartbeat_sequence")) {
        return { rows: [{ process_generation: "8", heartbeat_sequence: "19" }], rowCount: 1 };
      }
      if (sql.startsWith("SELECT helper_inspection_id")) return {
        rows: [{ helper_inspection_id: null, helper_inspection_sha256: null,
          helper_inspection_target_generation: null, helper_inspection_observed_generation: null,
          helper_inspection_process_state: null, helper_inspection_healthy: null,
          helper_inspection_observed_at: null, helper_inspection_heartbeat_sequence: null }],
        rowCount: 1,
      };
      if (sql.startsWith("UPDATE server_credential_rotation_operations")) {
        return { rows: [{ helper_inspection_heartbeat_sequence: "19" }], rowCount: 1 };
      }
      throw new Error("Unexpected inspection persistence SQL: " + sql);
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const response = Buffer.from('{"inspection":"authenticated-helper-observation"}');
  const observedAt = new Date("2026-12-27T09:00:00.000Z");
  const result = await store.persistInspection({
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n,
    inspectionId: "inspection-8", response, targetGeneration: 8n,
    observedGeneration: 8n, processState: "running", healthy: true, observedAt,
  });
  assert.equal(result.responseSha256, createHash("sha256").update(response).digest("hex"));
  assert.equal(result.heartbeatSequence, 19n);
  assert.equal(result.alreadyPersisted, false);
  const serverLockIndex = statements.findIndex(sql => sql.startsWith("SELECT process_generation, heartbeat_sequence"));
  const operationLockIndex = statements.findIndex(sql => sql.startsWith("SELECT helper_inspection_id"));
  assert.ok(serverLockIndex > 0 && operationLockIndex > serverLockIndex);
  assert.match(statements[serverLockIndex], /FOR UPDATE/);
  assert.match(statements[operationLockIndex], /FOR UPDATE/);
  const update = statements.find(sql => sql.startsWith("UPDATE server_credential_rotation_operations")) ?? "";
  assert.match(update, /phase = 'start_requested'/);
  assert.match(update, /worker_id = \$2::uuid/);
  assert.match(update, /locked_by = \$3::uuid/);
  assert.match(update, /lease_epoch = \$4::bigint/);
  assert.match(update, /locked_until > clock_timestamp\(\)/);
  assert.match(update, /helper_inspection_id IS NULL/);
  const updateIndex = statements.findIndex(sql => sql.startsWith("UPDATE server_credential_rotation_operations"));
  assert.ok(updateIndex >= 0);
  assert.deepEqual(values[updateIndex]?.slice(0, 4), [OP, WORKER, LEASE, "4"]);
  assert.equal(statements.at(-1), "COMMIT");
});

test("Helper inspection persistence accepts exact retry and rejects changed observation bytes", async () => {
  const response = Buffer.from('{"inspection":"same-observation"}');
  const digest = createHash("sha256").update(response).digest("hex");
  const observedAt = new Date("2026-12-27T09:00:00.000Z");
  const makePool = (savedDigest: string) => {
    const client = {
      query: async (sql: string) => {
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [], rowCount: null };
        if (sql.startsWith("SELECT server_instance_id FROM server_credential_rotation_operations")) return { rows: [{ server_instance_id: SERVER }] };
        if (sql.startsWith("SELECT process_generation, heartbeat_sequence")) return { rows: [{ process_generation: "8", heartbeat_sequence: "21" }] };
        if (sql.startsWith("SELECT helper_inspection_id")) return { rows: [{
          helper_inspection_id: "inspection-8", helper_inspection_sha256: savedDigest,
          helper_inspection_target_generation: "8", helper_inspection_observed_generation: "8",
          helper_inspection_process_state: "running", helper_inspection_healthy: true,
          helper_inspection_observed_at: observedAt, helper_inspection_heartbeat_sequence: "19",
        }] };
        throw new Error("An exact retry must not issue an UPDATE.");
      },
      release: () => undefined,
    };
    return { connect: async () => client } as unknown as Pool;
  };
  const input = {
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n,
    inspectionId: "inspection-8", response, targetGeneration: 8n,
    observedGeneration: 8n, processState: "running" as const, healthy: true as const, observedAt,
  };
  const retry = await new PostgresServerCredentialRotationOperationWorkerStore(makePool(digest)).persistInspection(input);
  assert.equal(retry.alreadyPersisted, true);
  assert.equal(retry.heartbeatSequence, 19n);
  await assert.rejects(
    () => new PostgresServerCredentialRotationOperationWorkerStore(makePool("f".repeat(64))).persistInspection(input),
    /immutable persisted observation/,
  );
});

test("Helper inspection persistence rejects unhealthy or mismatched generations before database access", async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; throw new Error("unexpected connection"); } } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  await assert.rejects(() => store.persistInspection({
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n,
    inspectionId: "inspection-8", response: Buffer.from("x"), targetGeneration: 8n,
    observedGeneration: 7n, processState: "running", healthy: true, observedAt: new Date(),
  }));
  assert.equal(connected, false);
});


test("readiness finalization locks server before operation and atomically publishes ready", async () => {
  const statements: string[] = [];
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql.includes("SELECT server_instance_id FROM server_credential_rotation_operations")) {
        return { rows: [{ server_instance_id: SERVER }] };
      }
      if (sql.includes("FROM server_instances WHERE server_instance_id") && sql.includes("FOR UPDATE")) {
        return { rows: [{ status: "starting", process_generation: "8", heartbeat_sequence: "12", current_players: 0 }] };
      }
      if (sql.includes("FROM server_credential_rotation_operations WHERE operation_id") && sql.includes("FOR UPDATE")) {
        return { rows: [{
          target_process_generation: "8", phase: "start_requested", status: "processing",
          worker_id: WORKER, locked_by: LEASE, lease_epoch: "4",
          locked_until: new Date(Date.now() + 60_000), lease_live: true,
          helper_inspection_id: "inspect-8", helper_inspection_target_generation: "8",
          helper_inspection_observed_generation: "8", helper_inspection_process_state: "running",
          helper_inspection_healthy: true, helper_inspection_ready_heartbeat_sequence: "12",
        }] };
      }
      if (sql.startsWith("UPDATE server_credential_rotation_operations")) return { rowCount: 1, rows: [] };
      if (sql.startsWith("UPDATE server_instances")) return { rowCount: 1, rows: [] };
      return { rowCount: 0, rows: [] };
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  const result = await store.finalizeReadiness({
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n,
  });
  assert.deepEqual(result, {
    operationId: OP, serverInstanceId: SERVER, processGeneration: 8n, alreadyFinalized: false,
  });
  const serverLock = statements.findIndex(sql => sql.includes("FROM server_instances WHERE server_instance_id") && sql.includes("FOR UPDATE"));
  const operationLock = statements.findIndex(sql => sql.includes("FROM server_credential_rotation_operations WHERE operation_id") && sql.includes("FOR UPDATE"));
  assert.ok(serverLock >= 0 && operationLock > serverLock, "lock order must be server row before operation row");
  assert.ok(statements.some(sql => sql.startsWith("UPDATE server_credential_rotation_operations") && sql.includes("phase = 'ready'")));
  assert.ok(statements.some(sql => sql.startsWith("UPDATE server_instances") && sql.includes("status = 'ready'")));
  assert.equal(statements.at(-1), "COMMIT");
});

test("readiness finalization rejects a heartbeat newer than the recorded ready heartbeat", async () => {
  const statements: string[] = [];
  const client = {
    query: async (sql: string) => {
      statements.push(sql);
      if (sql.includes("SELECT server_instance_id FROM server_credential_rotation_operations")) {
        return { rows: [{ server_instance_id: SERVER }] };
      }
      if (sql.includes("FROM server_instances WHERE server_instance_id") && sql.includes("FOR UPDATE")) {
        return { rows: [{ status: "starting", process_generation: "8", heartbeat_sequence: "13", current_players: 0 }] };
      }
      if (sql.includes("FROM server_credential_rotation_operations WHERE operation_id") && sql.includes("FOR UPDATE")) {
        return { rows: [{
          target_process_generation: "8", phase: "start_requested", status: "processing",
          worker_id: WORKER, locked_by: LEASE, lease_epoch: "4",
          locked_until: new Date(Date.now() + 60_000), lease_live: true,
          helper_inspection_id: "inspect-8", helper_inspection_target_generation: "8",
          helper_inspection_observed_generation: "8", helper_inspection_process_state: "running",
          helper_inspection_healthy: true, helper_inspection_ready_heartbeat_sequence: "12",
        }] };
      }
      return { rowCount: 0, rows: [] };
    },
    release: () => undefined,
  };
  const pool = { connect: async () => client } as unknown as Pool;
  const store = new PostgresServerCredentialRotationOperationWorkerStore(pool);
  await assert.rejects(() => store.finalizeReadiness({
    operationId: OP, workerId: WORKER, leaseToken: LEASE, leaseEpoch: 4n,
  }), /Latest registry heartbeat/);
  assert.equal(statements.some(sql => sql.startsWith("UPDATE server_credential_rotation_operations")), false);
  assert.equal(statements.at(-1), "ROLLBACK");
});
