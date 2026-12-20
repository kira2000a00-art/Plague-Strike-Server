import type { MobileAuthService } from "./mobile-auth-service.js";
import type { MobileIdentityProvider } from "./oidc-id-token-verifier.js";
import type { SteamLoginRateLimit } from "./steam-auth-http-handler.js";

const TOKEN_PATTERN = /^pszs_[A-Za-z0-9_-]{43}$/;
const CHALLENGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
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

function parseOrigins(origins: readonly string[]): Set<string> {
  if (origins.length === 0) throw new TypeError("At least one explicit HTTPS origin is required.");
  const result = new Set<string>();
  for (const value of origins) {
    let url: URL;
    try { url = new URL(value); } catch { throw new TypeError("Invalid allowed origin."); }
    if (url.protocol !== "https:" || url.origin !== value || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) {
      throw new TypeError("Allowed origins must be exact HTTPS origins.");
    }
    result.add(url.origin);
  }
  return result;
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new TypeError("JSON required.");
  }
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) {
    throw new RangeError("Body too large.");
  }
  if (!request.body) throw new TypeError("Body required.");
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
        throw new RangeError("Body too large.");
      }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new TypeError("JSON object required.");
  return parsed as Record<string, unknown>;
}

function sessionCookie(token: string, expiresAt: string, name: string, sameSite: "Strict" | "Lax"): string {
  if (!TOKEN_PATTERN.test(token)) throw new TypeError("Invalid session token.");
  const expiry = new Date(expiresAt);
  if (!Number.isFinite(expiry.getTime())) throw new TypeError("Invalid session expiry.");
  const maxAge = Math.max(0, Math.floor((expiry.getTime() - Date.now()) / 1000));
  return `${name}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; Expires=${expiry.toUTCString()}; Secure; HttpOnly; SameSite=${sameSite}`;
}

/** Public native/browser OIDC login with a short-lived server-issued nonce challenge. */
export function createMobileAuthHttpHandler(dependencies: {
  provider: MobileIdentityProvider;
  service: Pick<MobileAuthService, "createChallenge" | "authenticate">;
  rateLimit: SteamLoginRateLimit;
  allowedOrigins: readonly string[];
  cookieName?: string;
  cookieSameSite?: "Strict" | "Lax";
}) {
  const origins = parseOrigins(dependencies.allowedOrigins);
  const name = dependencies.cookieName ?? "__Host-psz_session";
  const sameSite = dependencies.cookieSameSite ?? "Lax";
  if (!/^__Host-[A-Za-z0-9_-]{1,48}$/.test(name)) throw new TypeError("Session cookie must use __Host- prefix.");

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const base = `/v1/auth/${dependencies.provider}`;
    const isChallenge = url.pathname === base + "/challenge";
    if (url.pathname !== base && !isChallenge) return json({ error: "NOT_FOUND" }, 404);
    if (url.protocol !== "https:") return json({ error: "HTTPS_REQUIRED" }, 400);
    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    if (request.headers.has("cookie") || request.headers.has("authorization")) {
      return json({ error: "EXISTING_CREDENTIALS_NOT_ALLOWED" }, 400);
    }
    const origin = request.headers.get("origin");
    if (origin !== null && !origins.has(origin)) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    if (request.headers.get("sec-fetch-site") === "cross-site") return json({ error: "CROSS_SITE_REQUEST_REJECTED" }, 403);

    let allowed: boolean;
    try { allowed = await dependencies.rateLimit.consume(request); }
    catch { return json({ error: "RATE_LIMIT_UNAVAILABLE" }, 503); }
    if (!allowed) return json({ error: "RATE_LIMITED" }, 429);

    if (isChallenge) {
      try {
        const body = await readBody(request);
        if (Object.keys(body).length !== 0) return json({ error: "INVALID_REQUEST" }, 400);
        const challenge = await dependencies.service.createChallenge();
        return json({
          status: "challenge_created",
          challengeId: challenge.challengeId,
          nonce: challenge.nonce,
          expiresAt: challenge.expiresAt,
        }, 201);
      } catch (error) {
        if (error instanceof RangeError) return json({ error: "BODY_TOO_LARGE" }, 413);
        if (error instanceof TypeError || error instanceof SyntaxError) return json({ error: "INVALID_REQUEST" }, 400);
        return json({ error: "AUTHENTICATION_UNAVAILABLE" }, 503);
      }
    }

    let body: Record<string, unknown>;
    try { body = await readBody(request); }
    catch (error) {
      if (error instanceof RangeError) return json({ error: "BODY_TOO_LARGE" }, 413);
      return json({ error: "INVALID_REQUEST" }, 400);
    }
    if (Object.keys(body).sort().join(",") !== "challengeId,idToken" ||
        typeof body.challengeId !== "string" || !CHALLENGE_ID_PATTERN.test(body.challengeId) ||
        typeof body.idToken !== "string" || body.idToken.length < 16 ||
        body.idToken.length > 12 * 1024 || body.idToken.trim() !== body.idToken) {
      return json({ error: "INVALID_REQUEST" }, 400);
    }

    let result: Awaited<ReturnType<MobileAuthService["authenticate"]>>;
    try { result = await dependencies.service.authenticate({ challengeId: body.challengeId, idToken: body.idToken }); }
    catch { return json({ error: "AUTHENTICATION_UNAVAILABLE" }, 503); }
    if (result.status === "invalid_request") return json({ error: "INVALID_REQUEST" }, 400);
    if (result.status === "invalid_challenge") return json({ error: "CHALLENGE_INVALID_OR_EXPIRED" }, 401);
    if (result.status === "invalid_proof") return json({ error: "IDENTITY_TOKEN_INVALID" }, 401);
    if (result.status === "provider_unavailable") return json({ error: "IDENTITY_PROVIDER_UNAVAILABLE" }, 503);

    if (origin !== null) {
      const headers = new Headers();
      headers.set("Set-Cookie", sessionCookie(result.session.token, result.session.expiresAt, name, sameSite));
      return json({
        status: "authenticated",
        provider: result.provider,
        accountId: result.accountId,
        isNewAccount: result.isNewAccount,
        expiresAt: result.session.expiresAt,
      }, 200, headers);
    }
    return json({
      status: "authenticated",
      provider: result.provider,
      accountId: result.accountId,
      isNewAccount: result.isNewAccount,
      token: result.session.token,
      sessionId: result.session.sessionId,
      expiresAt: result.session.expiresAt,
    }, 200);
  };
}
