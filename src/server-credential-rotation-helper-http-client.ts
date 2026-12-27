import { X509Certificate, createPrivateKey } from "node:crypto";
import { request as httpsRequest, Agent } from "node:https";
import type { IncomingMessage } from "node:http";
import { checkServerIdentity, type PeerCertificate } from "node:tls";
import type { CredentialRotationReceiptAction } from "./server-credential-rotation-helper-receipt.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BACKEND_URI_SAN = "spiffe://psz/backend/credential-rotation-worker";
const MAX_ENVELOPE_BYTES = 65_536;
const MAX_RECEIPT_BYTES = 2_048;
const RECEIPT_CONTENT_TYPE = "application/vnd.psz.pszr-v1";
const ENVELOPE_CONTENT_TYPE = "application/vnd.psz.pszh-v1";

const ACTION_PATH: Record<CredentialRotationReceiptAction, string> = {
  process_fenced: "process-fenced",
  secrets_staged: "secrets-staged",
  credential_activated: "credential-activated",
  start_requested: "start-requested",
};

export type CredentialRotationHelperTransportErrorCode =
  | "invalid_input"
  | "invalid_client_identity"
  | "tls_identity_rejected"
  | "transport_failed"
  | "request_timeout"
  | "helper_http_rejected"
  | "invalid_helper_response"
  | "helper_response_too_large";

export class CredentialRotationHelperTransportError extends Error {
  constructor(
    readonly code: CredentialRotationHelperTransportErrorCode,
    readonly httpStatus?: number,
  ) {
    super(code);
    this.name = "CredentialRotationHelperTransportError";
  }
}

export interface CredentialRotationHelperHttpClientConfig {
  /** Trusted private-network service discovery. Must return an origin, not a request path. */
  resolveHelperOrigin(serverInstanceId: string): string | URL;
  /** Dedicated credential-rotation CA bundle; system/public roots are not used. */
  caBundlePem: string | Buffer;
  backendClientCertificatePem: string | Buffer;
  backendClientPrivateKeyPem: string | Buffer;
  timeoutMs?: number;
  nowUnixMilliseconds?: () => number;
}

export interface CredentialRotationHelperActionInput {
  operationId: string;
  serverInstanceId: string;
  action: CredentialRotationReceiptAction;
  envelope: Uint8Array;
}

function failInput(): never {
  throw new CredentialRotationHelperTransportError("invalid_input");
}

function uriSans(subjectAltName: string | undefined): string[] {
  if (!subjectAltName) return [];
  return subjectAltName.split(/,\s*/u)
    .filter(item => item.startsWith("URI:"))
    .map(item => item.slice(4));
}

function assertCertificateValidity(certificate: X509Certificate, now: number): void {
  const validFrom = Date.parse(certificate.validFrom);
  const validTo = Date.parse(certificate.validTo);
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) || now < validFrom || now >= validTo) {
    throw new CredentialRotationHelperTransportError("invalid_client_identity");
  }
}

function normalizeOrigin(value: string | URL): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return failInput();
  }
  if (url.protocol !== "https:" || url.username || url.password ||
      (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash ||
      !url.hostname || url.port === "0") {
    return failInput();
  }
  return url;
}

function createAgent(
  config: CredentialRotationHelperHttpClientConfig,
  expectedHelperUriSan: string,
  now: number,
): Agent {
  const ca = Buffer.isBuffer(config.caBundlePem)
    ? Buffer.from(config.caBundlePem)
    : Buffer.from(config.caBundlePem, "utf8");
  const clientCertificatePem = Buffer.isBuffer(config.backendClientCertificatePem)
    ? Buffer.from(config.backendClientCertificatePem)
    : Buffer.from(config.backendClientCertificatePem, "utf8");
  const clientPrivateKeyPem = Buffer.isBuffer(config.backendClientPrivateKeyPem)
    ? Buffer.from(config.backendClientPrivateKeyPem)
    : Buffer.from(config.backendClientPrivateKeyPem, "utf8");

  if (ca.byteLength === 0 || !ca.includes(Buffer.from("-----BEGIN CERTIFICATE-----", "ascii"))) {
    throw new CredentialRotationHelperTransportError("invalid_client_identity");
  }

  let certificate: X509Certificate;
  let privateKey;
  try {
    certificate = new X509Certificate(clientCertificatePem);
    privateKey = createPrivateKey(clientPrivateKeyPem);
  } catch {
    throw new CredentialRotationHelperTransportError("invalid_client_identity");
  }

  assertCertificateValidity(certificate, now);
  const clientUriSans = uriSans(certificate.subjectAltName);
  if (clientUriSans.length !== 1 || clientUriSans[0] !== BACKEND_URI_SAN ||
      !certificate.checkPrivateKey(privateKey)) {
    throw new CredentialRotationHelperTransportError("invalid_client_identity");
  }

  return new Agent({
    ca,
    cert: clientCertificatePem,
    key: clientPrivateKeyPem,
    rejectUnauthorized: true,
    minVersion: "TLSv1.3",
    maxVersion: "TLSv1.3",
    keepAlive: false,
    checkServerIdentity: (hostname: string, peerCertificate: PeerCertificate) => {
      const hostnameError = checkServerIdentity(hostname, peerCertificate);
      if (hostnameError) return hostnameError;
      const helperUriSans = uriSans(peerCertificate.subjectaltname);
      if (helperUriSans.length !== 1 || helperUriSans[0] !== expectedHelperUriSan) {
        const error = new Error("Credential rotation helper URI SAN does not match the target server.");
        Object.assign(error, { code: "ERR_TLS_CERT_ALTNAME_INVALID" });
        return error;
      }
      return undefined;
    },
  });
}

function contentType(response: IncomingMessage): string {
  const value = response.headers["content-type"];
  return typeof value === "string" ? value.split(";", 1)[0].trim().toLowerCase() : "";
}

/**
 * Sends only the immutable PSZH envelope over TLS 1.3 mTLS and returns raw PSZR
 * bytes. It deliberately does not parse, trust, or persist the helper receipt.
 * The caller must pass the bytes to the PSZR verifier and fenced PostgreSQL store.
 */
export class CredentialRotationHelperHttpClient {
  private readonly timeoutMs: number;
  private readonly nowUnixMilliseconds: () => number;

  constructor(private readonly config: CredentialRotationHelperHttpClientConfig) {
    if (!config || typeof config.resolveHelperOrigin !== "function") failInput();
    this.timeoutMs = config.timeoutMs ?? 30_000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1_000 || this.timeoutMs > 120_000) {
      failInput();
    }
    this.nowUnixMilliseconds = config.nowUnixMilliseconds ?? Date.now;
    if (typeof this.nowUnixMilliseconds !== "function") failInput();
  }

  async performAction(input: CredentialRotationHelperActionInput): Promise<Buffer> {
    if (!input || !UUID.test(input.operationId) || !UUID.test(input.serverInstanceId) ||
        !Object.hasOwn(ACTION_PATH, input.action) ||
        !(input.envelope instanceof Uint8Array) ||
        input.envelope.byteLength < 1 || input.envelope.byteLength > MAX_ENVELOPE_BYTES) {
      failInput();
    }

    let origin: URL;
    try {
      origin = normalizeOrigin(this.config.resolveHelperOrigin(input.serverInstanceId));
    } catch (error) {
      if (error instanceof CredentialRotationHelperTransportError) throw error;
      throw new CredentialRotationHelperTransportError("invalid_input");
    }

    const expectedHelperUriSan = `spiffe://psz/server-helper/${input.serverInstanceId}`;
    const nowUnixMilliseconds = this.nowUnixMilliseconds();
    if (!Number.isSafeInteger(nowUnixMilliseconds)) {
      throw new CredentialRotationHelperTransportError("invalid_client_identity");
    }
    const agent = createAgent(this.config, expectedHelperUriSan, nowUnixMilliseconds);
    const url = new URL(
      `/v1/credential-rotations/${input.operationId}/actions/${ACTION_PATH[input.action]}`,
      origin,
    );
    const envelope = Buffer.from(input.envelope);

    try {
      return await new Promise<Buffer>((resolve, reject) => {
        let settled = false;
        const finish = (error?: Error, value?: Buffer): void => {
          if (settled) return;
          settled = true;
          agent.destroy();
          if (error) reject(error);
          else resolve(value as Buffer);
        };

        const request = httpsRequest(url, {
          method: "POST",
          agent,
          headers: {
            "Content-Type": ENVELOPE_CONTENT_TYPE,
            "Accept": RECEIPT_CONTENT_TYPE,
            "Cache-Control": "no-store",
            "Content-Length": String(envelope.byteLength),
          },
        }, response => {
          if (response.statusCode !== 200) {
            response.resume();
            finish(new CredentialRotationHelperTransportError(
              "helper_http_rejected", response.statusCode,
            ));
            return;
          }
          if (contentType(response) !== RECEIPT_CONTENT_TYPE ||
              (typeof response.headers["content-encoding"] === "string" &&
                response.headers["content-encoding"].trim().toLowerCase() !== "identity")) {
            response.resume();
            finish(new CredentialRotationHelperTransportError("invalid_helper_response"));
            return;
          }
          const declaredLength = response.headers["content-length"];
          if (typeof declaredLength === "string" &&
              (!/^\d+$/u.test(declaredLength) || Number(declaredLength) > MAX_RECEIPT_BYTES)) {
            response.resume();
            finish(new CredentialRotationHelperTransportError("helper_response_too_large"));
            return;
          }

          const chunks: Buffer[] = [];
          let totalBytes = 0;
          response.on("data", (chunk: Buffer | string) => {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += bytes.byteLength;
            if (totalBytes > MAX_RECEIPT_BYTES) {
              response.destroy();
              finish(new CredentialRotationHelperTransportError("helper_response_too_large"));
              return;
            }
            chunks.push(bytes);
          });
          response.once("aborted", () => finish(
            new CredentialRotationHelperTransportError("invalid_helper_response"),
          ));
          response.once("error", () => finish(
            new CredentialRotationHelperTransportError("transport_failed"),
          ));
          response.once("end", () => {
            if (totalBytes < 1) {
              finish(new CredentialRotationHelperTransportError("invalid_helper_response"));
              return;
            }
            finish(undefined, Buffer.concat(chunks, totalBytes));
          });
        });

        request.setTimeout(this.timeoutMs, () => {
          request.destroy(new CredentialRotationHelperTransportError("request_timeout"));
        });
        request.once("error", error => {
          if (error instanceof CredentialRotationHelperTransportError) {
            finish(error);
            return;
          }
          const code = (error as NodeJS.ErrnoException).code;
          finish(new CredentialRotationHelperTransportError(
            code === "ERR_TLS_CERT_ALTNAME_INVALID"
              ? "tls_identity_rejected"
              : "transport_failed",
          ));
        });
        request.end(envelope);
      });
    } catch (error) {
      if (error instanceof CredentialRotationHelperTransportError) throw error;
      throw new CredentialRotationHelperTransportError("transport_failed");
    }
  }
}
