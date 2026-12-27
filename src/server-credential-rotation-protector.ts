import { createCipheriv, createHash, randomBytes } from "node:crypto";

export interface ProtectedCredentialCandidate {
  credentialHash: string;
  candidateCiphertext: Buffer;
  wrappedDek: Buffer;
}

function aad(operationId: string, serverInstanceId: string, targetGeneration: number, purpose: "candidate" | "dek"): Buffer {
  return Buffer.from([
    "psz-credential-rotation-v1",
    operationId,
    serverInstanceId,
    String(targetGeneration),
    purpose,
  ].join("\\0"), "utf8");
}

function encrypt(key: Uint8Array, plaintext: Uint8Array, associatedData: Buffer): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(associatedData);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}

/** Per-operation AES-256-GCM DEK plus KEK wrapping. No plaintext is returned or logged. */
export function protectCredentialCandidate(input: {
  credential: string;
  operationId: string;
  serverInstanceId: string;
  targetGeneration: number;
  operationalKek: Uint8Array;
}): ProtectedCredentialCandidate {
  if (typeof input.credential !== "string" || !/^pszproc_[A-Za-z0-9_-]{43}$/.test(input.credential) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.operationId) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.serverInstanceId) ||
      !Number.isSafeInteger(input.targetGeneration) || input.targetGeneration < 1 ||
      !(input.operationalKek instanceof Uint8Array) || input.operationalKek.byteLength !== 32) {
    throw new TypeError("Invalid credential candidate protection input.");
  }
  const dek = randomBytes(32);
  try {
    const context = {
      operationId: input.operationId,
      serverInstanceId: input.serverInstanceId,
      targetGeneration: input.targetGeneration,
    };
    return {
      credentialHash: createHash("sha256").update(input.credential, "utf8").digest("hex"),
      candidateCiphertext: encrypt(dek, Buffer.from(input.credential, "utf8"),
        aad(context.operationId, context.serverInstanceId, context.targetGeneration, "candidate")),
      wrappedDek: encrypt(input.operationalKek, dek,
        aad(context.operationId, context.serverInstanceId, context.targetGeneration, "dek")),
    };
  } finally {
    dek.fill(0);
  }
}

export function createAdmissionCredentialCandidate(): string {
  return "pszproc_" + randomBytes(32).toString("base64url");
}
