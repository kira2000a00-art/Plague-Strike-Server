import type { AuthenticatedSessionRequest } from "./session-http-handler.js";
import type { AdmissionIdentityProvider, AuthenticatedPlayerIdentity } from "./admission.js";
import type { TrustedMatchAllocation, ReservationIssueResult } from "./reservation-issuer.js";

export interface PlayerAdmissionAllocation extends TrustedMatchAllocation {
  buildId: string;
}

export interface PlayerAdmissionRateLimit {
  consume(input: {
    accountId: string;
    action: "admission";
    request: Request;
  }): Promise<boolean>;
}

export interface PlayerAdmissionIdentityStore {
  findIdentityForAccount(
    accountId: string,
    provider: AdmissionIdentityProvider,
  ): Promise<{ provider: AdmissionIdentityProvider; providerSubject: string } | null>;
}

const IDENTITY_PREFERENCE: readonly AdmissionIdentityProvider[] = ["steam", "apple", "google", "eos"];
const ACCOUNT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const SUBJECT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const BUILD_PATTERN = /^[A-Za-z0-9._+-]{1,128}$/;
const MAX_BODY_BYTES = 4096;

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Pragma": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
}

function parseAllowedOrigins(origins: readonly string[]): Set<string> {
  if (origins.length === 0) throw new TypeError("At least one explicit HTTPS origin is required.");
  const parsed = new Set<string>();
  for (const value of origins) {
    let url: URL;
    try { url = new URL(value); } catch { throw new TypeError("Invalid allowed origin."); }
    if (url.protocol !== "https:" || url.origin !== value || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) {
      throw new TypeError("Allowed origins must be exact HTTPS origins without paths.");
    }
    parsed.add(url.origin);
  }
  return parsed;
}

async function readBody(request: Request): Promise<unknown> {
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") throw new TypeError("Unsupported media type.");
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BODY_BYTES)) {
    throw new RangeError("Request body is too large.");
  }
  if (!request.body) throw new TypeError("Request body is required.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new RangeError("Request body is too large.");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new TypeError("Request body must be valid JSON."); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TypeError("Request body must be an object.");
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== "buildId" || keys[1] !== "protocolVersion" ||
      typeof record.buildId !== "string" || !BUILD_PATTERN.test(record.buildId) ||
      !Number.isSafeInteger(record.protocolVersion) || (record.protocolVersion as number) < 1) {
    throw new TypeError("Request must contain only a valid buildId and protocolVersion.");
  }
  return { buildId: record.buildId, protocolVersion: record.protocolVersion };
}

/**
 * Player-facing grant issuance. Account identity comes only from the PSZ session;
 * a linked platform identity and active allocation are read from trusted storage.
 * Steam is preferred when linked, followed by Apple, Google and EOS.
 */
export function createPlayerAdmissionHttpHandler(dependencies: {
  authenticate(request: Request): Promise<AuthenticatedSessionRequest | null>;
  verifyCsrf(request: Request, session: AuthenticatedSessionRequest): Promise<boolean>;
  rateLimit: PlayerAdmissionRateLimit;
  allowedOrigins: readonly string[];
  identities: PlayerAdmissionIdentityStore;
  allocations: { findActiveAllocationWithBuild(accountId: string): Promise<PlayerAdmissionAllocation | null> };
  issuer: {
    issue(
      identity: AuthenticatedPlayerIdentity,
      allocation: TrustedMatchAllocation,
    ): Promise<ReservationIssueResult>;
  };
  protocolVersion: number;
  identityProviders?: readonly AdmissionIdentityProvider[];
}) {
  const allowedOrigins = parseAllowedOrigins(dependencies.allowedOrigins);
  const identityPreference = dependencies.identityProviders ?? IDENTITY_PREFERENCE;
  if (!Number.isSafeInteger(dependencies.protocolVersion) || dependencies.protocolVersion < 1) {
    throw new TypeError("Admission protocol version must be a positive integer.");
  }

  return async function handlePlayerAdmission(request: Request): Promise<Response> {
    if (new URL(request.url).protocol !== "https:") return json({ error: "HTTPS_REQUIRED" }, 400);
    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

    const origin = request.headers.get("origin");
    if (origin !== null && !allowedOrigins.has(origin)) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);

    let session: AuthenticatedSessionRequest | null;
    try { session = await dependencies.authenticate(request); }
    catch { return json({ error: "AUTHENTICATION_UNAVAILABLE" }, 503); }
    if (!session || !ACCOUNT_PATTERN.test(session.accountId) ||
        typeof session.sessionBindingSecret !== "string" ||
        session.sessionBindingSecret.length < 32 || session.sessionBindingSecret.length > 512 ||
        (session.transport !== "cookie" && session.transport !== "bearer")) {
      return json({ error: "AUTHENTICATION_REQUIRED" }, 401);
    }

    if (session.transport === "cookie") {
      if (origin === null) return json({ error: "ORIGIN_REQUIRED" }, 403);
      let csrfValid = false;
      try { csrfValid = await dependencies.verifyCsrf(request, session); }
      catch { return json({ error: "CSRF_VALIDATION_UNAVAILABLE" }, 503); }
      if (!csrfValid) return json({ error: "CSRF_REJECTED" }, 403);
    } else if (origin !== null) {
      // Native Bearer sessions must not be mixed with browser-origin requests.
      return json({ error: "BEARER_ORIGIN_NOT_ALLOWED" }, 403);
    }

    let allowed: boolean;
    try {
      allowed = await dependencies.rateLimit.consume({
        accountId: session.accountId,
        action: "admission",
        request,
      });
    } catch {
      return json({ error: "RATE_LIMIT_UNAVAILABLE" }, 503);
    }
    if (!allowed) return json({ error: "RATE_LIMITED" }, 429);

    let body: { buildId: string; protocolVersion: number };
    try { body = await readBody(request) as typeof body; }
    catch (error) {
      if (error instanceof RangeError) return json({ error: "BODY_TOO_LARGE" }, 413);
      return json({ error: "INVALID_REQUEST" }, 400);
    }
    if (body.protocolVersion !== dependencies.protocolVersion) {
      return json({ error: "PROTOCOL_VERSION_MISMATCH" }, 409);
    }

    try {
      let linkedIdentity: AuthenticatedPlayerIdentity | null = null;
      for (const provider of identityPreference) {
        const candidate = await dependencies.identities.findIdentityForAccount(session.accountId, provider);
        if (candidate && candidate.provider === provider &&
            SUBJECT_PATTERN.test(candidate.providerSubject)) {
          linkedIdentity = {
            accountId: session.accountId,
            provider: candidate.provider,
            providerSubject: candidate.providerSubject,
          };
          break;
        }
      }
      if (!linkedIdentity) {
        return json({ error: "PLATFORM_IDENTITY_REQUIRED" }, 409);
      }

      const allocation = await dependencies.allocations.findActiveAllocationWithBuild(session.accountId);
      if (!allocation || allocation.buildId !== body.buildId) {
        return json({ error: "ALLOCATION_UNAVAILABLE_OR_BUILD_MISMATCH" }, 409);
      }
      const result = await dependencies.issuer.issue(linkedIdentity, allocation);
      if (result.status === "allocation_request_conflict") {
        return json({ error: "ADMISSION_REQUEST_CONFLICT" }, 409);
      }
      return json({
        reservationId: result.reservationId,
        token: result.token,
        expiresAtSeconds: result.expiresAtSeconds,
      }, 200);
    } catch {
      return json({ error: "ADMISSION_ISSUANCE_UNAVAILABLE" }, 503);
    }
  };
}
