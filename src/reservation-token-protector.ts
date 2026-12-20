import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export interface ReservationTokenProtector {
  seal(token: string, context: string): Promise<string>;
  open(protectedToken: string, context: string): Promise<string>;
}

/**
 * AES-256-GCM envelope encryption for short-lived admission grants at rest.
 * Supply a dedicated 32-byte key from secret management; never reuse the JWT key.
 */
export function createAesGcmReservationTokenProtector(key: Uint8Array): ReservationTokenProtector {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32) {
    throw new TypeError("Reservation token encryption key must be exactly 32 bytes.");
  }
  const encryptionKey = Buffer.from(key);

  return {
    async seal(token, context) {
      if (typeof token !== "string" || token.length === 0 || token.length > 8192 ||
          typeof context !== "string" || context.length === 0 || context.length > 1024) {
        throw new TypeError("Invalid reservation token protection input.");
      }
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", encryptionKey, nonce);
      cipher.setAAD(Buffer.from(context, "utf8"));
      const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return ["v1", nonce.toString("base64url"), tag.toString("base64url"),
        ciphertext.toString("base64url")].join(".");
    },
    async open(protectedToken, context) {
      if (typeof protectedToken !== "string" || protectedToken.length > 16_384 ||
          typeof context !== "string" || context.length === 0 || context.length > 1024) {
        throw new TypeError("Invalid protected reservation token.");
      }
      const parts = protectedToken.split(".");
      if (parts.length !== 4 || parts[0] !== "v1") {
        throw new TypeError("Unsupported protected reservation token format.");
      }
      const nonce = Buffer.from(parts[1], "base64url");
      const tag = Buffer.from(parts[2], "base64url");
      const ciphertext = Buffer.from(parts[3], "base64url");
      if (nonce.length !== 12 || tag.length !== 16 || ciphertext.length === 0 ||
          nonce.toString("base64url") !== parts[1] || tag.toString("base64url") !== parts[2] ||
          ciphertext.toString("base64url") !== parts[3]) {
        throw new TypeError("Malformed protected reservation token.");
      }
      const decipher = createDecipheriv("aes-256-gcm", encryptionKey, nonce);
      decipher.setAAD(Buffer.from(context, "utf8"));
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    },
  };
}
