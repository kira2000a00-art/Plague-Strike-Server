import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool } from "pg";
import { PostgresServerCredentialRotationOperationWorkerStore } from "./postgres-server-credential-rotation-operation-worker-store.js";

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
