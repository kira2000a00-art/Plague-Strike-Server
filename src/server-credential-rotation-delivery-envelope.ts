import {
  createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey,
  diffieHellman, generateKeyPairSync, sign, verify, type KeyObject,
} from "node:crypto";

const VERSION = 1;
const KEM_ID = 0x0020;
const KDF_ID = 0x0001;
const AEAD_ID = 0x0002;
const MAX_TTL_SECONDS = 300;
const CLOCK_SKEW_SECONDS = 30;
const RAW_X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const SIGNATURE_DOMAIN = Buffer.from("psz-credential-rotation-envelope-signature-v1\0", "ascii");
const INFO_DOMAIN = Buffer.from("psz-credential-rotation-hpke-v1\0", "ascii");
const AAD_DOMAIN = Buffer.from("psz-credential-rotation-envelope-aad-v1\0", "ascii");
const AT_REST_DOMAIN = "psz-credential-rotation-v1";

export interface CredentialRotationEnvelopeInput {
  operationId: string;
  serverInstanceId: string;
  expectedProcessGeneration: bigint;
  targetProcessGeneration: bigint;
  issuedAtUnixSeconds: number;
  expiresAtUnixSeconds: number;
  recipientHelperKeyId: string;
  recipientHpkePublicKey: Uint8Array;
  backendSigningKeyId: string;
  backendSigningPrivateKeyPem: string;
  operationalKek: Uint8Array;
  wrappedDek: Uint8Array;
  candidateCiphertext: Uint8Array;
  expectedCredentialHash: string;
  nowUnixSeconds?: number;
}

export interface ParsedCredentialRotationEnvelope {
  operationId: string;
  serverInstanceId: string;
  expectedProcessGeneration: bigint;
  targetProcessGeneration: bigint;
  issuedAtUnixSeconds: bigint;
  expiresAtUnixSeconds: bigint;
  recipientHelperKeyId: string;
  backendSigningKeyId: string;
  enc: Buffer;
  ciphertext: Buffer;
  signature: Buffer;
  signedBytes: Buffer;
  envelopeBytes: Buffer;
}

function fail(): never {
  throw new TypeError("Invalid credential rotation envelope.");
}
function uuidBytes(value: string): Buffer {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) return fail();
  return Buffer.from(value.replaceAll("-", ""), "hex");
}
function uuidText(value: Buffer): string {
  const hex = value.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function keyId(value: string): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(value)) return fail();
  return Buffer.from(value, "ascii");
}
function u16(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) return fail();
  const out = Buffer.alloc(2); out.writeUInt16BE(value); return out;
}
function u32(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) return fail();
  const out = Buffer.alloc(4); out.writeUInt32BE(value); return out;
}
function u64(value: bigint): Buffer {
  if (typeof value !== "bigint" || value < 0n || value > 0xffffffffffffffffn) return fail();
  const out = Buffer.alloc(8); out.writeBigUInt64BE(value); return out;
}
function lengthPrefixed16(value: Buffer): Buffer {
  if (value.length < 1 || value.length > 128) return fail();
  return Buffer.concat([u16(value.length), value]);
}
function hmacSha256(key: Uint8Array, data: Uint8Array): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Buffer {
  return hmacSha256(salt.byteLength ? salt : Buffer.alloc(32), ikm);
}
function hkdfExpand(prk: Uint8Array, info: Uint8Array, length: number): Buffer {
  if (!Number.isInteger(length) || length < 0 || length > 255 * 32) return fail();
  const blocks: Buffer[] = [];
  let previous: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  for (let counter = 1; Buffer.concat(blocks).length < length; counter++) {
    previous = hmacSha256(prk, Buffer.concat([previous, Buffer.from(info), Buffer.from([counter])]));
    blocks.push(previous);
  }
  return Buffer.concat(blocks).subarray(0, length);
}
function labeledExtract(salt: Uint8Array, suiteId: Buffer, label: string, ikm: Uint8Array): Buffer {
  return hkdfExtract(salt, Buffer.concat([Buffer.from("HPKE-v1", "ascii"), suiteId, Buffer.from(label, "ascii"), Buffer.from(ikm)]));
}
function labeledExpand(prk: Uint8Array, suiteId: Buffer, label: string, info: Uint8Array, length: number): Buffer {
  return hkdfExpand(prk, Buffer.concat([u16(length), Buffer.from("HPKE-v1", "ascii"), suiteId,
    Buffer.from(label, "ascii"), Buffer.from(info)]), length);
}
function x25519Public(raw: Uint8Array) {
  if (!(raw instanceof Uint8Array) || raw.byteLength !== 32) return fail();
  return createPublicKey({ key: Buffer.concat([RAW_X25519_SPKI_PREFIX, Buffer.from(raw)]), format: "der", type: "spki" });
}
function rawX25519Public(key: KeyObject): Buffer {
  const der = key.export({ format: "der", type: "spki" });
  if (der.length !== RAW_X25519_SPKI_PREFIX.length + 32 ||
      !der.subarray(0, RAW_X25519_SPKI_PREFIX.length).equals(RAW_X25519_SPKI_PREFIX)) return fail();
  return der.subarray(-32);
}
function hpkeSuiteId(): Buffer {
  return Buffer.concat([Buffer.from("HPKE", "ascii"), u16(KEM_ID), u16(KDF_ID), u16(AEAD_ID)]);
}
function kemSuiteId(): Buffer {
  return Buffer.concat([Buffer.from("KEM", "ascii"), u16(KEM_ID)]);
}
function buildInfo(input: {
  operationId: string; serverInstanceId: string; expectedProcessGeneration: bigint;
  targetProcessGeneration: bigint; recipientKeyId: Buffer;
}): Buffer {
  return Buffer.concat([INFO_DOMAIN, uuidBytes(input.operationId), uuidBytes(input.serverInstanceId),
    u64(input.expectedProcessGeneration), u64(input.targetProcessGeneration), lengthPrefixed16(input.recipientKeyId)]);
}
function buildAad(input: {
  operationId: string; serverInstanceId: string; expectedProcessGeneration: bigint;
  targetProcessGeneration: bigint; issuedAtUnixSeconds: bigint; expiresAtUnixSeconds: bigint;
  recipientKeyId: Buffer; signingKeyId: Buffer;
}): Buffer {
  return Buffer.concat([AAD_DOMAIN, u16(VERSION), u16(KEM_ID), u16(KDF_ID), u16(AEAD_ID),
    uuidBytes(input.operationId), uuidBytes(input.serverInstanceId),
    u64(input.expectedProcessGeneration), u64(input.targetProcessGeneration),
    u64(input.issuedAtUnixSeconds), u64(input.expiresAtUnixSeconds),
    lengthPrefixed16(input.recipientKeyId), lengthPrefixed16(input.signingKeyId)]);
}
function hpkeSealBase(recipientPublicKey: Uint8Array, info: Buffer, aad: Buffer, plaintext: Buffer): { enc: Buffer; ciphertext: Buffer } {
  const recipient = x25519Public(recipientPublicKey);
  const ephemeral = generateKeyPairSync("x25519");
  const enc = rawX25519Public(ephemeral.publicKey);
  const dh = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient });
  const kemContext = Buffer.concat([enc, Buffer.from(recipientPublicKey)]);
  const eaePrk = labeledExtract(Buffer.alloc(0), kemSuiteId(), "eae_prk", dh);
  const sharedSecret = labeledExpand(eaePrk, kemSuiteId(), "shared_secret", kemContext, 32);
  const suite = hpkeSuiteId();
  const pskIdHash = labeledExtract(Buffer.alloc(0), suite, "psk_id_hash", Buffer.alloc(0));
  const infoHash = labeledExtract(Buffer.alloc(0), suite, "info_hash", info);
  const keyScheduleContext = Buffer.concat([Buffer.from([0]), pskIdHash, infoHash]);
  const secret = labeledExtract(sharedSecret, suite, "secret", Buffer.alloc(0));
  const key = labeledExpand(secret, suite, "key", keyScheduleContext, 32);
  const baseNonce = labeledExpand(secret, suite, "base_nonce", keyScheduleContext, 12);
  const cipher = createCipheriv("aes-256-gcm", key, baseNonce);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const ciphertext = Buffer.concat([body, cipher.getAuthTag()]);
  dh.fill(0); eaePrk.fill(0); sharedSecret.fill(0); secret.fill(0); key.fill(0); baseNonce.fill(0);
  return { enc, ciphertext };
}
function decryptAtRest(input: CredentialRotationEnvelopeInput): Buffer {
  if (!(input.operationalKek instanceof Uint8Array) || input.operationalKek.byteLength !== 32 ||
      !(input.wrappedDek instanceof Uint8Array) || input.wrappedDek.byteLength !== 60 ||
      !(input.candidateCiphertext instanceof Uint8Array) || input.candidateCiphertext.byteLength < 29) return fail();
  const generation = input.targetProcessGeneration.toString(10);
  const context = [AT_REST_DOMAIN, input.operationId, input.serverInstanceId, generation];
  const unwrapAad = Buffer.from([...context, "dek"].join("\0"), "utf8");
  const wrapped = Buffer.from(input.wrappedDek);
  const unwrap = createDecipheriv("aes-256-gcm", input.operationalKek, wrapped.subarray(0, 12));
  unwrap.setAAD(unwrapAad);
  unwrap.setAuthTag(wrapped.subarray(12, 28));
  const dek = Buffer.concat([unwrap.update(wrapped.subarray(28)), unwrap.final()]);
  try {
    if (dek.length !== 32) return fail();
    const encrypted = Buffer.from(input.candidateCiphertext);
    const decipher = createDecipheriv("aes-256-gcm", dek, encrypted.subarray(0, 12));
    decipher.setAAD(Buffer.from([...context, "candidate"].join("\0"), "utf8"));
    decipher.setAuthTag(encrypted.subarray(12, 28));
    const plaintext = Buffer.concat([decipher.update(encrypted.subarray(28)), decipher.final()]);
    const digest = createHash("sha256").update(plaintext).digest("hex");
    if (digest !== input.expectedCredentialHash || !/^pszproc_[A-Za-z0-9_-]{43}$/.test(plaintext.toString("utf8"))) {
      plaintext.fill(0); return fail();
    }
    return plaintext;
  } finally {
    dek.fill(0);
  }
}

/** Creates the canonical signed PSZH v1 envelope; plaintext exists only in this call's memory. */
export function createCredentialRotationDeliveryEnvelope(input: CredentialRotationEnvelopeInput): { envelope: Buffer; envelopeDigest: string } {
  const now = input.nowUnixSeconds ?? Math.floor(Date.now() / 1000);
  const recipientKeyId = keyId(input.recipientHelperKeyId);
  const signingKeyId = keyId(input.backendSigningKeyId);
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(input.issuedAtUnixSeconds) ||
      !Number.isSafeInteger(input.expiresAtUnixSeconds) || input.issuedAtUnixSeconds > now + CLOCK_SKEW_SECONDS ||
      input.issuedAtUnixSeconds < now - MAX_TTL_SECONDS ||
      input.expiresAtUnixSeconds <= now || input.expiresAtUnixSeconds <= input.issuedAtUnixSeconds ||
      input.expiresAtUnixSeconds - input.issuedAtUnixSeconds > MAX_TTL_SECONDS ||
      input.targetProcessGeneration !== input.expectedProcessGeneration + 1n ||
      input.expectedProcessGeneration < 0n || input.targetProcessGeneration < 1n ||
      input.expectedProcessGeneration > 9223372036854775806n || input.targetProcessGeneration > 9223372036854775807n ||
      !(input.recipientHpkePublicKey instanceof Uint8Array) || input.recipientHpkePublicKey.byteLength !== 32 ||
      typeof input.backendSigningPrivateKeyPem !== "string" || !input.backendSigningPrivateKeyPem.includes("PRIVATE KEY")) return fail();

  const plain = decryptAtRest(input);
  try {
    const issued = BigInt(input.issuedAtUnixSeconds);
    const expires = BigInt(input.expiresAtUnixSeconds);
    const info = buildInfo({ operationId: input.operationId, serverInstanceId: input.serverInstanceId,
      expectedProcessGeneration: input.expectedProcessGeneration, targetProcessGeneration: input.targetProcessGeneration,
      recipientKeyId });
    const aad = buildAad({ operationId: input.operationId, serverInstanceId: input.serverInstanceId,
      expectedProcessGeneration: input.expectedProcessGeneration, targetProcessGeneration: input.targetProcessGeneration,
      issuedAtUnixSeconds: issued, expiresAtUnixSeconds: expires, recipientKeyId, signingKeyId });
    const sealed = hpkeSealBase(input.recipientHpkePublicKey, info, aad, plain);
    const unsigned = Buffer.concat([
      Buffer.from("PSZH", "ascii"), u16(VERSION), u16(KEM_ID), u16(KDF_ID), u16(AEAD_ID), u16(0),
      u64(issued), u64(expires), u64(input.expectedProcessGeneration), u64(input.targetProcessGeneration),
      uuidBytes(input.operationId), uuidBytes(input.serverInstanceId),
      lengthPrefixed16(recipientKeyId), lengthPrefixed16(signingKeyId),
      sealed.enc, u32(sealed.ciphertext.length), sealed.ciphertext,
    ]);
    const signature = sign(null, Buffer.concat([SIGNATURE_DOMAIN, unsigned]), createPrivateKey(input.backendSigningPrivateKeyPem));
    if (signature.length !== 64) return fail();
    const envelope = Buffer.concat([unsigned, signature]);
    return { envelope, envelopeDigest: createHash("sha256").update(envelope).digest("hex") };
  } finally {
    plain.fill(0);
  }
}

/** Strict parser: rejects trailing bytes, non-canonical lengths, unknown suites and malformed identifiers. */
export function parseCredentialRotationDeliveryEnvelope(bytes: Uint8Array): ParsedCredentialRotationEnvelope {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 4 + 10 + 32 + 32 + 6 + 32 + 4 + 16 + 64) return fail();
  const b = Buffer.from(bytes);
  let p = 0;
  const take = (n: number) => { if (!Number.isInteger(n) || n < 0 || p + n > b.length) return fail(); const v = b.subarray(p, p + n); p += n; return v; };
  const read16 = () => take(2).readUInt16BE(0);
  const read32 = () => take(4).readUInt32BE(0);
  const read64 = () => take(8).readBigUInt64BE(0);
  const readId = () => { const n = read16(); if (n < 1 || n > 128) return fail(); const v = take(n); const s = v.toString("ascii"); if (!/^[A-Za-z0-9._:-]{1,128}$/.test(s) || !Buffer.from(s, "ascii").equals(v)) return fail(); return s; };
  if (!take(4).equals(Buffer.from("PSZH", "ascii"))) return fail();
  if (read16() !== VERSION || read16() !== KEM_ID || read16() !== KDF_ID || read16() !== AEAD_ID || read16() !== 0) return fail();
  const issued = read64(), expires = read64(), expected = read64(), target = read64();
  const operationId = uuidText(take(16)), serverInstanceId = uuidText(take(16));
  uuidBytes(operationId); uuidBytes(serverInstanceId);
  const recipientHelperKeyId = readId(), backendSigningKeyId = readId();
  const enc = Buffer.from(take(32));
  const cipherLength = read32();
  if (cipherLength < 16 || cipherLength > 4096) return fail();
  const ciphertext = Buffer.from(take(cipherLength));
  const signedEnd = p;
  const signature = Buffer.from(take(64));
  if (p !== b.length || target !== expected + 1n || expires <= issued ||
      expected > 9223372036854775806n || target > 9223372036854775807n) return fail();
  return {
    operationId, serverInstanceId, expectedProcessGeneration: expected, targetProcessGeneration: target,
    issuedAtUnixSeconds: issued, expiresAtUnixSeconds: expires, recipientHelperKeyId, backendSigningKeyId,
    enc, ciphertext, signature, signedBytes: b.subarray(0, signedEnd), envelopeBytes: b,
  };
}

/** Verifies sender signature and freshness before a helper attempts HPKE decryption. */
export function verifyCredentialRotationDeliveryEnvelope(input: {
  envelope: Uint8Array; backendSigningPublicKeyPem: string; expectedBackendSigningKeyId: string;
  expectedOperationId: string; expectedServerInstanceId: string; expectedRecipientHelperKeyId: string;
  expectedProcessGeneration: bigint; nowUnixSeconds?: number;
}): ParsedCredentialRotationEnvelope {
  const parsed = parseCredentialRotationDeliveryEnvelope(input.envelope);
  const now = BigInt(input.nowUnixSeconds ?? Math.floor(Date.now() / 1000));
  if (parsed.backendSigningKeyId !== input.expectedBackendSigningKeyId ||
      parsed.operationId !== input.expectedOperationId ||
      parsed.serverInstanceId !== input.expectedServerInstanceId ||
      parsed.recipientHelperKeyId !== input.expectedRecipientHelperKeyId ||
      parsed.expectedProcessGeneration !== input.expectedProcessGeneration ||
      parsed.issuedAtUnixSeconds > now + BigInt(CLOCK_SKEW_SECONDS) ||
      parsed.issuedAtUnixSeconds < now - BigInt(MAX_TTL_SECONDS) ||
      parsed.expiresAtUnixSeconds <= now ||
      parsed.expiresAtUnixSeconds - parsed.issuedAtUnixSeconds > BigInt(MAX_TTL_SECONDS) ||
      !verify(null, Buffer.concat([SIGNATURE_DOMAIN, parsed.signedBytes]),
        createPublicKey(input.backendSigningPublicKeyPem), parsed.signature)) return fail();
  return parsed;
}
