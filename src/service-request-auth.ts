import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface ServiceRequestHeaders {
  keyId: string;
  timestamp: string;
  nonce: string;
  signature: string;
}

export interface ServiceRequestInput {
  method: string;
  /** Exact origin-form request target, including query string when present. */
  path: string;
  body: string | Uint8Array;
  headers: ServiceRequestHeaders;
}

export interface ServiceRequestNonceStore {
  /** Atomically claims a nonce for a principal until the supplied Unix timestamp. */
  claim(principalId: string, nonce: string, expiresAtSeconds: number): Promise<boolean>;
}

export interface ServicePrincipal {
  id: string;
  permissions: readonly string[];
}

export type ServiceRequestAuthResult =
  | { status: "authenticated"; principal: ServicePrincipal }
  | { status: "invalid" }
  | { status: "expired" }
  | { status: "forbidden" }
  | { status: "replayed" }
  | { status: "unavailable" };

interface ServiceKey {
  secret: string;
  principalId: string;
  permissions: readonly string[];
}

const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;
const SIGNATURE_PATTERN = /^[a-f0-9]{64}$/;

function validRequestTarget(path: string): boolean {
  return typeof path === "string" && path.length > 0 && path.length <= 2048 && path.startsWith("/") &&
    !path.includes("#") && !/[\r\n]/.test(path);
}

function validBody(body: unknown): body is string | Uint8Array {
  return typeof body === "string" || body instanceof Uint8Array;
}

function bodyDigest(body: string | Uint8Array): string {
  return createHash("sha256").update(body).digest("hex");
}

function canonicalMessage(input: {
  keyId: string;
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  body: string | Uint8Array;
}): string {
  return [
    "psz-service-request-v1",
    input.keyId,
    input.method.toUpperCase(),
    input.path,
    input.timestamp,
    input.nonce,
    bodyDigest(input.body),
  ].join("\n");
}

function signCanonical(secret: string, message: string): string {
  return createHmac("sha256", secret).update(message).digest("hex");
}

function validateKey(keyId: string, key: ServiceKey): void {
  if (!KEY_ID_PATTERN.test(keyId) || typeof key.secret !== "string" ||
      Buffer.byteLength(key.secret, "utf8") < 32 ||
      typeof key.principalId !== "string" || key.principalId.length === 0 ||
      !Array.isArray(key.permissions) || key.permissions.some((p) => typeof p !== "string" || p.length === 0)) {
    throw new TypeError("Each service key needs a valid key ID, a secret of at least 32 bytes, a principal, and permissions.");
  }
}

/** Create this in the trusted calling service; keep the secret outside source control. */
export function createServiceRequestSigner(config: {
  keyId: string;
  secret: string;
  now?: () => number;
  createNonce?: () => string;
}) {
  validateKey(config.keyId, { secret: config.secret, principalId: "signer", permissions: [] });
  const now = config.now ?? (() => Math.floor(Date.now() / 1000));
  const createNonce = config.createNonce ?? (() => randomBytes(24).toString("base64url"));

  return {
    sign(request: { method: string; path: string; body: string | Uint8Array }): ServiceRequestHeaders {
      if (!/^[A-Za-z]{3,10}$/.test(request.method) || !validRequestTarget(request.path)) {
        throw new TypeError("A valid HTTP method and exact request target are required.");
      }
      const timestamp = String(now());
      const nonce = createNonce();
      if (!Number.isSafeInteger(Number(timestamp)) || !NONCE_PATTERN.test(nonce)) {
        throw new TypeError("Signer produced an invalid timestamp or nonce.");
      }
      const message = canonicalMessage({
        keyId: config.keyId,
        method: request.method,
        path: request.path,
        timestamp,
        nonce,
        body: request.body,
      });
      return {
        keyId: config.keyId,
        timestamp,
        nonce,
        signature: signCanonical(config.secret, message),
      };
    },
  };
}

/**
 * HMAC request authentication with timestamp validation and a shared atomic
 * nonce store. Key IDs permit controlled key rotation; principal permissions
 * are configured by the receiving backend, never supplied by the caller.
 */
export function createServiceRequestAuthenticator(config: {
  keys: Record<string, ServiceKey>;
  nonceStore: ServiceRequestNonceStore;
  clockSkewSeconds?: number;
  now?: () => number;
}) {
  const clockSkewSeconds = config.clockSkewSeconds ?? 30;
  const now = config.now ?? (() => Math.floor(Date.now() / 1000));
  if (!Number.isSafeInteger(clockSkewSeconds) || clockSkewSeconds < 1 || clockSkewSeconds > 120) {
    throw new TypeError("clockSkewSeconds must be an integer from 1 to 120.");
  }
  for (const [keyId, key] of Object.entries(config.keys)) validateKey(keyId, key);

  return {
    async authenticate(request: ServiceRequestInput, requiredPermission: string): Promise<ServiceRequestAuthResult> {
      if (request === null || typeof request !== "object" || request.headers === null ||
          typeof request.headers !== "object") return { status: "invalid" };
      const { headers } = request;
      if (typeof request.method !== "string" || !/^[A-Za-z]{3,10}$/.test(request.method) ||
          !validRequestTarget(request.path) || !validBody(request.body) ||
          typeof headers.keyId !== "string" || !KEY_ID_PATTERN.test(headers.keyId) ||
          typeof headers.nonce !== "string" || !NONCE_PATTERN.test(headers.nonce) ||
          typeof headers.signature !== "string" || !SIGNATURE_PATTERN.test(headers.signature) ||
          typeof headers.timestamp !== "string" || !/^\d{1,12}$/.test(headers.timestamp) ||
          typeof requiredPermission !== "string" || requiredPermission.length === 0) {
        return { status: "invalid" };
      }

      if (!Object.hasOwn(config.keys, headers.keyId)) return { status: "invalid" };
      const key = config.keys[headers.keyId];
      if (!key) return { status: "invalid" };
      const timestamp = Number(headers.timestamp);
      const currentTime = now();
      if (!Number.isSafeInteger(timestamp) || Math.abs(currentTime - timestamp) > clockSkewSeconds) {
        return { status: "expired" };
      }

      const expected = signCanonical(key.secret, canonicalMessage({
        keyId: headers.keyId,
        method: request.method,
        path: request.path,
        timestamp: headers.timestamp,
        nonce: headers.nonce,
        body: request.body,
      }));
      const expectedBytes = Buffer.from(expected, "hex");
      const suppliedBytes = Buffer.from(headers.signature, "hex");
      if (expectedBytes.length !== suppliedBytes.length || !timingSafeEqual(expectedBytes, suppliedBytes)) {
        return { status: "invalid" };
      }

      if (!key.permissions.includes(requiredPermission)) return { status: "forbidden" };

      try {
        const claimed = await config.nonceStore.claim(
          key.principalId,
          headers.nonce,
          timestamp + clockSkewSeconds + 1,
        );
        if (!claimed) return { status: "replayed" };
      } catch {
        return { status: "unavailable" };
      }

      return {
        status: "authenticated",
        principal: { id: key.principalId, permissions: [...key.permissions] },
      };
    },
  };
}
