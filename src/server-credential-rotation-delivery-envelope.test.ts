import assert from "node:assert/strict";
import {
  createDecipheriv, createHash, createHmac, createPublicKey,
  diffieHellman, generateKeyPairSync,
} from "node:crypto";
import { test } from "node:test";
import {
  createCredentialRotationDeliveryEnvelope,
  parseCredentialRotationDeliveryEnvelope,
  verifyCredentialRotationDeliveryEnvelope,
} from "./server-credential-rotation-delivery-envelope.js";
import { createAdmissionCredentialCandidate, protectCredentialCandidate } from "./server-credential-rotation-protector.js";

const X25519_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const INFO_PREFIX = Buffer.from("psz-credential-rotation-hpke-v1\0", "ascii");
const AAD_PREFIX = Buffer.from("psz-credential-rotation-envelope-aad-v1\0", "ascii");
const OP = "3f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10";
const SERVER = "4f4b3f3d-9d4b-4b3a-8b7c-6a3f0c9b4e10";
const RECIPIENT_KEY_ID = "helper-hpke-2026-01";
const SIGNING_KEY_ID = "backend-ed25519-2026-01";

function hmac(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac("sha256", key).update(data).digest();
}
function extract(salt: Uint8Array, ikm: Uint8Array): Buffer {
  return hmac(salt.length ? salt : Buffer.alloc(32), ikm);
}
function expand(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  let t: Buffer<ArrayBufferLike> = Buffer.alloc(0); const blocks: Buffer[] = [];
  for (let i = 1; Buffer.concat(blocks).length < length; i++) {
    t = hmac(prk, Buffer.concat([t, Buffer.from(info), Buffer.from([i])]));
    blocks.push(t);
  }
  return Buffer.concat(blocks).subarray(0, length);
}
function lExtract(salt: Uint8Array, suite: Buffer, label: string, ikm: Uint8Array): Buffer {
  return extract(salt, Buffer.concat([Buffer.from("HPKE-v1"), suite, Buffer.from(label), Buffer.from(ikm)]));
}
function lExpand(prk: Uint8Array, suite: Buffer, label: string, info: Uint8Array, length: number): Buffer {
  const n = Buffer.alloc(2); n.writeUInt16BE(length);
  return expand(prk, Buffer.concat([n, Buffer.from("HPKE-v1"), suite, Buffer.from(label), Buffer.from(info)]), length);
}
function u16(n: number): Buffer { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; }
function u64(n: bigint): Buffer { const b = Buffer.alloc(8); b.writeBigUInt64BE(n); return b; }
function uuid(s: string): Buffer { return Buffer.from(s.replaceAll("-", ""), "hex"); }
function lp(s: string): Buffer { const b = Buffer.from(s); return Buffer.concat([u16(b.length), b]); }
function openEnvelope(input: {
  recipientPrivateKey: import("node:crypto").KeyObject;
  recipientPublicKey: Buffer;
  envelope: ReturnType<typeof parseCredentialRotationDeliveryEnvelope>;
}): Buffer {
  const p = input.envelope;
  const suiteKem = Buffer.concat([Buffer.from("KEM"), u16(0x0020)]);
  const suite = Buffer.concat([Buffer.from("HPKE"), u16(0x0020), u16(0x0001), u16(0x0002)]);
  const ephemeralPublic = createPublicKey({ key: Buffer.concat([X25519_PREFIX, p.enc]), format: "der", type: "spki" });
  const dh = diffieHellman({ privateKey: input.recipientPrivateKey, publicKey: ephemeralPublic });
  const kemContext = Buffer.concat([p.enc, input.recipientPublicKey]);
  const eae = lExtract(Buffer.alloc(0), suiteKem, "eae_prk", dh);
  const shared = lExpand(eae, suiteKem, "shared_secret", kemContext, 32);
  const pskIdHash = lExtract(Buffer.alloc(0), suite, "psk_id_hash", Buffer.alloc(0));
  const info = Buffer.concat([INFO_PREFIX, uuid(p.operationId), uuid(p.serverInstanceId),
    u64(p.expectedProcessGeneration), u64(p.targetProcessGeneration), lp(p.recipientHelperKeyId)]);
  const infoHash = lExtract(Buffer.alloc(0), suite, "info_hash", info);
  const context = Buffer.concat([Buffer.from([0]), pskIdHash, infoHash]);
  const secret = lExtract(shared, suite, "secret", Buffer.alloc(0));
  const key = lExpand(secret, suite, "key", context, 32);
  const nonce = lExpand(secret, suite, "base_nonce", context, 12);
  const aad = Buffer.concat([AAD_PREFIX, u16(1), u16(0x0020), u16(0x0001), u16(0x0002),
    uuid(p.operationId), uuid(p.serverInstanceId), u64(p.expectedProcessGeneration), u64(p.targetProcessGeneration),
    u64(p.issuedAtUnixSeconds), u64(p.expiresAtUnixSeconds), lp(p.recipientHelperKeyId), lp(p.backendSigningKeyId)]);
  const body = p.ciphertext.subarray(0, -16);
  const tag = p.ciphertext.subarray(-16);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(aad); decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(body), decipher.final()]);
  dh.fill(0); eae.fill(0); shared.fill(0); secret.fill(0); key.fill(0); nonce.fill(0);
  return plaintext;
}

test("PSZH v1 envelope is canonical, signed and HPKE-decryptable by the pinned helper key", () => {
  const recipient = generateKeyPairSync("x25519");
  const recipientDer = recipient.publicKey.export({ format: "der", type: "spki" });
  const recipientRaw = Buffer.from(recipientDer.subarray(-32));
  const backend = generateKeyPairSync("ed25519");
  const signingPrivatePem = backend.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const signingPublicPem = backend.publicKey.export({ format: "pem", type: "spki" }).toString();
  const operationalKek = Buffer.alloc(32, 0x5a);
  const candidate = createAdmissionCredentialCandidate();
  const protectedCandidate = protectCredentialCandidate({
    credential: candidate, operationId: OP, serverInstanceId: SERVER,
    targetGeneration: 8, operationalKek,
  });
  const envelope = createCredentialRotationDeliveryEnvelope({
    operationId: OP, serverInstanceId: SERVER,
    expectedProcessGeneration: 7n, targetProcessGeneration: 8n,
    issuedAtUnixSeconds: 1_000, expiresAtUnixSeconds: 1_120, nowUnixSeconds: 1_050,
    recipientHelperKeyId: RECIPIENT_KEY_ID, recipientHpkePublicKey: recipientRaw,
    backendSigningKeyId: SIGNING_KEY_ID, backendSigningPrivateKeyPem: signingPrivatePem,
    operationalKek, wrappedDek: protectedCandidate.wrappedDek,
    candidateCiphertext: protectedCandidate.candidateCiphertext,
    expectedCredentialHash: protectedCandidate.credentialHash,
  });
  const parsed = verifyCredentialRotationDeliveryEnvelope({
    envelope: envelope.envelope, backendSigningPublicKeyPem: signingPublicPem, expectedBackendSigningKeyId: SIGNING_KEY_ID, expectedOperationId: OP, expectedServerInstanceId: SERVER,
    expectedRecipientHelperKeyId: RECIPIENT_KEY_ID, expectedProcessGeneration: 7n, nowUnixSeconds: 1_050,
  });
  assert.equal(parsed.backendSigningKeyId, SIGNING_KEY_ID);
  assert.throws(() => verifyCredentialRotationDeliveryEnvelope({
    envelope: envelope.envelope, backendSigningPublicKeyPem: signingPublicPem,
    expectedBackendSigningKeyId: SIGNING_KEY_ID, expectedOperationId: SERVER,
    expectedServerInstanceId: SERVER, expectedRecipientHelperKeyId: RECIPIENT_KEY_ID,
    expectedProcessGeneration: 7n, nowUnixSeconds: 1_050,
  }));
  assert.equal(envelope.envelopeDigest, createHash("sha256").update(envelope.envelope).digest("hex"));
  assert.equal(parsed.targetProcessGeneration, 8n);
  assert.equal(openEnvelope({
    recipientPrivateKey: recipient.privateKey, recipientPublicKey: recipientRaw, envelope: parsed,
  }).toString("utf8"), candidate);
  assert.deepEqual(parseCredentialRotationDeliveryEnvelope(envelope.envelope).envelopeBytes, envelope.envelope);
  operationalKek.fill(0);
});

test("PSZH v1 rejects signature tampering, truncation, wrong server and expired envelopes", () => {
  const recipient = generateKeyPairSync("x25519");
  const raw = Buffer.from(recipient.publicKey.export({ format: "der", type: "spki" }).subarray(-32));
  const backend = generateKeyPairSync("ed25519");
  const privatePem = backend.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const publicPem = backend.publicKey.export({ format: "pem", type: "spki" }).toString();
  const kek = Buffer.alloc(32, 0x33);
  const candidate = createAdmissionCredentialCandidate();
  const protectedCandidate = protectCredentialCandidate({
    credential: candidate, operationId: OP, serverInstanceId: SERVER, targetGeneration: 8, operationalKek: kek,
  });
  const envelope = createCredentialRotationDeliveryEnvelope({
    operationId: OP, serverInstanceId: SERVER, expectedProcessGeneration: 7n, targetProcessGeneration: 8n,
    issuedAtUnixSeconds: 1_000, expiresAtUnixSeconds: 1_100, nowUnixSeconds: 1_050,
    recipientHelperKeyId: RECIPIENT_KEY_ID, recipientHpkePublicKey: raw,
    backendSigningKeyId: SIGNING_KEY_ID, backendSigningPrivateKeyPem: privatePem,
    operationalKek: kek, wrappedDek: protectedCandidate.wrappedDek,
    candidateCiphertext: protectedCandidate.candidateCiphertext, expectedCredentialHash: protectedCandidate.credentialHash,
  });
  const tampered = Buffer.from(envelope.envelope); tampered[20] ^= 1;
  assert.throws(() => verifyCredentialRotationDeliveryEnvelope({
    envelope: tampered, backendSigningPublicKeyPem: publicPem, expectedBackendSigningKeyId: SIGNING_KEY_ID, expectedOperationId: OP, expectedServerInstanceId: SERVER,
    expectedRecipientHelperKeyId: RECIPIENT_KEY_ID, expectedProcessGeneration: 7n, nowUnixSeconds: 1_050,
  }));
  assert.throws(() => parseCredentialRotationDeliveryEnvelope(envelope.envelope.subarray(0, -1)));
  assert.throws(() => verifyCredentialRotationDeliveryEnvelope({
    envelope: envelope.envelope, backendSigningPublicKeyPem: publicPem, expectedBackendSigningKeyId: "untrusted-signing-key", expectedOperationId: OP, expectedServerInstanceId: SERVER,
    expectedRecipientHelperKeyId: RECIPIENT_KEY_ID, expectedProcessGeneration: 7n, nowUnixSeconds: 1_050,
  }));
  assert.throws(() => verifyCredentialRotationDeliveryEnvelope({
    envelope: envelope.envelope, backendSigningPublicKeyPem: publicPem, expectedBackendSigningKeyId: SIGNING_KEY_ID, expectedOperationId: OP, expectedServerInstanceId: OP,
    expectedRecipientHelperKeyId: RECIPIENT_KEY_ID, expectedProcessGeneration: 7n, nowUnixSeconds: 1_050,
  }));
  assert.throws(() => verifyCredentialRotationDeliveryEnvelope({
    envelope: envelope.envelope, backendSigningPublicKeyPem: publicPem, expectedBackendSigningKeyId: SIGNING_KEY_ID, expectedOperationId: OP, expectedServerInstanceId: SERVER,
    expectedRecipientHelperKeyId: RECIPIENT_KEY_ID, expectedProcessGeneration: 7n, nowUnixSeconds: 1_101,
  }));
  kek.fill(0);
});
