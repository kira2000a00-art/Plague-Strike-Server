import assert from "node:assert/strict";
import { createDecipheriv, randomBytes } from "node:crypto";
import test from "node:test";
import {
  createAdmissionCredentialCandidate,
  protectCredentialCandidate,
} from "./server-credential-rotation-protector.js";

function aad(operationId: string, serverInstanceId: string, targetGeneration: number, purpose: "candidate" | "dek"): Buffer {
  return Buffer.from([
    "psz-credential-rotation-v1", operationId, serverInstanceId, String(targetGeneration), purpose,
  ].join("\\0"), "utf8");
}
function decrypt(key: Uint8Array, payload: Uint8Array, associatedData: Buffer): Buffer {
  const bytes = Buffer.from(payload);
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAAD(associatedData);
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
}

test("credential candidate uses a fresh DEK and context-bound AES-256-GCM envelopes", () => {
  const operationId = "59000000-0000-4000-8000-000000000001";
  const serverInstanceId = "59000000-0000-4000-8000-000000000002";
  const targetGeneration = 8;
  const kek = randomBytes(32);
  const credential = createAdmissionCredentialCandidate();
  const protectedValue = protectCredentialCandidate({
    credential, operationId, serverInstanceId, targetGeneration, operationalKek: kek,
  });
  assert.match(credential, /^pszproc_[A-Za-z0-9_-]{43}$/);
  assert.equal(protectedValue.credentialHash.length, 64);
  assert.equal(protectedValue.wrappedDek.length, 60);

  const dek = decrypt(kek, protectedValue.wrappedDek,
    aad(operationId, serverInstanceId, targetGeneration, "dek"));
  assert.equal(dek.length, 32);
  const recovered = decrypt(dek, protectedValue.candidateCiphertext,
    aad(operationId, serverInstanceId, targetGeneration, "candidate")).toString("utf8");
  assert.equal(recovered, credential);

  assert.throws(() => decrypt(kek, protectedValue.wrappedDek,
    aad(operationId, serverInstanceId, targetGeneration + 1, "dek")));
  assert.throws(() => decrypt(dek, protectedValue.candidateCiphertext,
    aad(operationId, serverInstanceId, targetGeneration + 1, "candidate")));

  const second = protectCredentialCandidate({
    credential, operationId, serverInstanceId, targetGeneration, operationalKek: kek,
  });
  assert.notDeepEqual(second.wrappedDek, protectedValue.wrappedDek);
  assert.notDeepEqual(second.candidateCiphertext, protectedValue.candidateCiphertext);
  dek.fill(0);
  kek.fill(0);
});

test("credential candidate protector rejects malformed input and non-32-byte KEKs", () => {
  assert.throws(() => protectCredentialCandidate({
    credential: "not-a-process-credential",
    operationId: "59000000-0000-4000-8000-000000000001",
    serverInstanceId: "59000000-0000-4000-8000-000000000002",
    targetGeneration: 2,
    operationalKek: randomBytes(32),
  }), TypeError);
  assert.throws(() => protectCredentialCandidate({
    credential: createAdmissionCredentialCandidate(),
    operationId: "59000000-0000-4000-8000-000000000001",
    serverInstanceId: "59000000-0000-4000-8000-000000000002",
    targetGeneration: 2,
    operationalKek: randomBytes(31),
  }), TypeError);
});
