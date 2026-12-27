import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import type { Pool } from "pg";
import { PostgresServerCredentialRotationOperationWorkerStore } from "./postgres-server-credential-rotation-operation-worker-store.js";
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
  assert.match(updateSql, /hpke\\.key_purpose = 'hpke_x25519' AND hpke\\.status = 'active'/);
  assert.match(updateSql, /receipt\\.key_purpose = 'receipt_ed25519' AND receipt\\.status = 'active'/);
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
  assert.match(fallbackSelect, /worker_id = \\$3::uuid/);
  assert.match(fallbackSelect, /locked_by = \\$4::uuid/);
  assert.match(fallbackSelect, /lease_epoch = \\$5::bigint/);
  assert.match(fallbackSelect, /locked_until > clock_timestamp\\(\\)/);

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
