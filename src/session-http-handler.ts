import type { SessionService } from "./session-service.js";

export interface AuthenticatedSessionRequest {
  accountId: string;
  sessionBindingSecret: string;
  transport: "cookie" | "bearer";
}

export interface SessionRateLimit {
  consume(input: {
    accountId: string;
    action: "extend" | "rotate" | "revoke" | "admission" | "matchmaking";
    request: Request;
  }): Promise<boolean>;
}

export interface SessionHttpHandlerDependencies {
  service: Pick<SessionService, "extend" | "rotate" | "revoke">;
  authenticate(request: Request): Promise<AuthenticatedSessionRequest | null>;
  verifyCsrf(request: Request, session: AuthenticatedSessionRequest): Promise<boolean>;
  rateLimit: SessionRateLimit;
  allowedOrigins: readonly string[];
  cookieName?: string;
  cookieSameSite?: "Strict" | "Lax";
}

const TOKEN_PATTERN = /^pszs_[A-Za-z0-9_-]{43}$/;
const ACCOUNT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const SESSION_SECRET_MIN = 32;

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

function extractCookieToken(request: Request, cookieName: string): string | null | "invalid" {
  const header = request.headers.get("cookie");
  if (header === null) return null;
  const matches = header.split(";").map(part => part.trim())
    .filter(part => part.startsWith(cookieName + "="));
  if (matches.length === 0) return null;
  if (matches.length !== 1) return "invalid";
  let value: string;
  try { value = decodeURIComponent(matches[0]!.slice(cookieName.length + 1)); }
  catch { return "invalid"; }
  return TOKEN_PATTERN.test(value) ? value : "invalid";
}

function extractCredential(
  request: Request,
  transport: "cookie" | "bearer",
  cookieName: string,
): string | null {
  const authorization = request.headers.get("authorization");
  const cookie = extractCookieToken(request, cookieName);
  if (cookie === "invalid") return null;
  if (transport === "bearer") {
    if (cookie !== null || authorization === null) return null;
    const match = authorization.match(/^Bearer (pszs_[A-Za-z0-9_-]{43})$/);
    return match?.[1] ?? null;
  }
  if (authorization !== null || cookie === null) return null;
  return cookie;
}

function cookieHeader(name: string, token: string, expiresAt: string, sameSite: "Strict" | "Lax"): string {
  const expiry = new Date(expiresAt);
  if (!Number.isFinite(expiry.getTime())) throw new TypeError("Invalid session expiry.");
  const maxAge = Math.max(0, Math.floor((expiry.getTime() - Date.now()) / 1000));
  return `${name}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; Expires=${expiry.toUTCString()}; Secure; HttpOnly; SameSite=${sameSite}`;
}

function clearCookieHeader(name: string, sameSite: "Strict" | "Lax"): string {
  return `${name}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; HttpOnly; SameSite=${sameSite}`;
}

/**
 * Framework-neutral session management routes.
 * Mount behind the same trusted session authenticator used by account-link routes.
 */
export function createSessionHttpHandler(dependencies: SessionHttpHandlerDependencies) {
  const allowedOrigins = parseAllowedOrigins(dependencies.allowedOrigins);
  const cookieName = dependencies.cookieName ?? "__Host-psz_session";
  const sameSite = dependencies.cookieSameSite ?? "Lax";
  if (!/^__Host-[A-Za-z0-9_-]{1,48}$/.test(cookieName)) {
    throw new TypeError("Session cookie must use the __Host- prefix.");
  }

  return async function handleSessionRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== "https:") return json({ error: "HTTPS_REQUIRED" }, 400);

    const routes = new Map<string, "extend" | "rotate" | "revoke">([
      ["/v1/session/extend", "extend"],
      ["/v1/session/rotate", "rotate"],
      ["/v1/session/revoke", "revoke"],
    ]);
    const action = routes.get(url.pathname);
    if (!action) return json({ error: "NOT_FOUND" }, 404);
    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    if (request.body !== null) return json({ error: "REQUEST_BODY_NOT_ALLOWED" }, 400);

    const origin = request.headers.get("origin");
    if (origin !== null && !allowedOrigins.has(origin)) {
      return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    }

    let session: AuthenticatedSessionRequest | null;
    try { session = await dependencies.authenticate(request); }
    catch { return json({ error: "AUTHENTICATION_UNAVAILABLE" }, 503); }
    if (!session) return json({ error: "AUTHENTICATION_REQUIRED" }, 401);

    if (!ACCOUNT_PATTERN.test(session.accountId) ||
        typeof session.sessionBindingSecret !== "string" ||
        session.sessionBindingSecret.length < SESSION_SECRET_MIN ||
        session.sessionBindingSecret.length > 512 ||
        (session.transport !== "cookie" && session.transport !== "bearer")) {
      return json({ error: "AUTHENTICATION_REQUIRED" }, 401);
    }

    if (session.transport === "cookie") {
      if (origin === null) return json({ error: "ORIGIN_REQUIRED" }, 403);
      let csrfValid = false;
      try { csrfValid = await dependencies.verifyCsrf(request, session); }
      catch { return json({ error: "CSRF_VALIDATION_UNAVAILABLE" }, 503); }
      if (!csrfValid) return json({ error: "CSRF_REJECTED" }, 403);
    }

    const token = extractCredential(request, session.transport, cookieName);
    if (!token) return json({ error: "AUTHENTICATION_REQUIRED" }, 401);

    let allowed: boolean;
    try { allowed = await dependencies.rateLimit.consume({ accountId: session.accountId, action, request }); }
    catch { return json({ error: "RATE_LIMIT_UNAVAILABLE" }, 503); }
    if (!allowed) return json({ error: "RATE_LIMITED" }, 429);

    try {
      if (action === "extend") {
        const result = await dependencies.service.extend(token);
        if (!result) return json({ error: "SESSION_INVALID_OR_EXPIRED" }, 401);
        const headers = new Headers();
        if (session.transport === "cookie") {
          headers.set("Set-Cookie", cookieHeader(cookieName, token, result.expiresAt, sameSite));
        }
        return json({ status: "extended", expiresAt: result.expiresAt }, 200, headers);
      }

      if (action === "rotate") {
        const result = await dependencies.service.rotate(token);
        if (!result) return json({ error: "SESSION_INVALID_OR_EXPIRED" }, 401);
        const headers = new Headers();
        if (session.transport === "cookie") {
          headers.set("Set-Cookie", cookieHeader(cookieName, result.token, result.expiresAt, sameSite));
          return json({ status: "rotated", expiresAt: result.expiresAt }, 200, headers);
        }
        return json({
          status: "rotated",
          token: result.token,
          sessionId: result.sessionId,
          expiresAt: result.expiresAt,
        }, 200);
      }

      const revoked = await dependencies.service.revoke(token);
      if (!revoked) return json({ error: "SESSION_INVALID_OR_EXPIRED" }, 401);
      const headers = new Headers();
      if (session.transport === "cookie") headers.set("Set-Cookie", clearCookieHeader(cookieName, sameSite));
      return json({ status: "revoked" }, 200, headers);
    } catch {
      return json({ error: "SESSION_OPERATION_UNAVAILABLE" }, 503);
    }
  };
}
