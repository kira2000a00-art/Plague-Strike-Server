import type { SteamAuthService } from "./steam-auth-service.js";

export interface SteamLoginRateLimit {
  /** Must use trusted runtime/proxy client metadata and be shared across instances. */
  consume(request: Request): Promise<boolean>;
}

export interface SteamAuthHttpHandlerDependencies {
  service: Pick<SteamAuthService, "authenticate">;
  rateLimit: SteamLoginRateLimit;
  allowedOrigins: readonly string[];
  cookieName?: string;
  cookieSameSite?: "Strict" | "Lax";
}

const TOKEN_PATTERN = /^pszs_[A-Za-z0-9_-]{43}$/;
const MAX_BODY_BYTES = 16 * 1024;

function json(body: unknown, status: number, headers: HeadersInit = {}): Response {
  const result = new Headers(headers);
  result.set("Content-Type", "application/json; charset=utf-8");
  result.set("Cache-Control", "no-store");
  result.set("Pragma", "no-cache");
  result.set("X-Content-Type-Options", "nosniff");
  result.set("Referrer-Policy", "no-referrer");
  result.set("Cross-Origin-Resource-Policy", "same-origin");
  return new Response(JSON.stringify(body), { status, headers: result });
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

async function readBody(request: Request): Promise<string> {
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new TypeError("Content-Type must be application/json.");
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES)) {
    throw new RangeError("Request body too large.");
  }
  if (!request.body) throw new TypeError("Request body required.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new RangeError("Request body too large.");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function setSessionCookie(token: string, expiresAt: string, name: string, sameSite: "Strict" | "Lax"): string {
  if (!TOKEN_PATTERN.test(token)) throw new TypeError("Invalid session token returned by issuer.");
  const expiry = new Date(expiresAt);
  if (!Number.isFinite(expiry.getTime())) throw new TypeError("Invalid session expiry returned by issuer.");
  const maxAge = Math.max(0, Math.floor((expiry.getTime() - Date.now()) / 1000));
  return `${name}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; Expires=${expiry.toUTCString()}; Secure; HttpOnly; SameSite=${sameSite}`;
}

/**
 * Public Steam login endpoint. Browser requests receive an HttpOnly cookie;
 * native clients (requests without Origin) receive a Bearer token in JSON.
 */
export function createSteamAuthHttpHandler(dependencies: SteamAuthHttpHandlerDependencies) {
  const allowedOrigins = parseAllowedOrigins(dependencies.allowedOrigins);
  const cookieName = dependencies.cookieName ?? "__Host-psz_session";
  const sameSite = dependencies.cookieSameSite ?? "Lax";
  if (!/^__Host-[A-Za-z0-9_-]{1,48}$/.test(cookieName)) {
    throw new TypeError("Session cookie must use the __Host- prefix.");
  }

  return async function handleSteamAuthRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== "https:") return json({ error: "HTTPS_REQUIRED" }, 400);
    if (url.pathname !== "/v1/auth/steam") return json({ error: "NOT_FOUND" }, 404);
    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    if (request.headers.has("cookie") || request.headers.has("authorization")) {
      return json({ error: "EXISTING_CREDENTIALS_NOT_ALLOWED" }, 400);
    }
    const origin = request.headers.get("origin");
    if (origin !== null && !allowedOrigins.has(origin)) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    if (request.headers.get("sec-fetch-site") === "cross-site") return json({ error: "CROSS_SITE_REQUEST_REJECTED" }, 403);

    let allowed: boolean;
    try { allowed = await dependencies.rateLimit.consume(request); }
    catch { return json({ error: "RATE_LIMIT_UNAVAILABLE" }, 503); }
    if (!allowed) return json({ error: "RATE_LIMITED" }, 429);

    let parsed: unknown;
    try { parsed = JSON.parse(await readBody(request)); }
    catch (error) {
      if (error instanceof RangeError) return json({ error: "BODY_TOO_LARGE" }, 413);
      return json({ error: "INVALID_REQUEST" }, 400);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return json({ error: "INVALID_REQUEST" }, 400);
    }
    const body = parsed as Record<string, unknown>;
    if (Object.keys(body).length !== 1 || Object.keys(body)[0] !== "platformProof" ||
        typeof body.platformProof !== "string" || body.platformProof.length < 2 ||
        body.platformProof.length > 12 * 1024 || body.platformProof.trim() !== body.platformProof) {
      return json({ error: "INVALID_REQUEST" }, 400);
    }

    let result: Awaited<ReturnType<SteamAuthService["authenticate"]>>;
    try { result = await dependencies.service.authenticate(body.platformProof); }
    catch { return json({ error: "AUTHENTICATION_UNAVAILABLE" }, 503); }
    if (result.status === "invalid_proof") return json({ error: "STEAM_TICKET_INVALID" }, 401);
    if (result.status === "provider_unavailable") return json({ error: "STEAM_UNAVAILABLE" }, 503);

    if (origin !== null) {
      const headers = new Headers();
      headers.set("Set-Cookie", setSessionCookie(result.session.token, result.session.expiresAt, cookieName, sameSite));
      return json({
        status: "authenticated",
        accountId: result.accountId,
        isNewAccount: result.isNewAccount,
        expiresAt: result.session.expiresAt,
      }, 200, headers);
    }

    return json({
      status: "authenticated",
      accountId: result.accountId,
      isNewAccount: result.isNewAccount,
      token: result.session.token,
      sessionId: result.session.sessionId,
      expiresAt: result.session.expiresAt,
    }, 200);
  };
}
