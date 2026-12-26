import { randomBytes } from "node:crypto";
import type { SteamAuthService } from "./steam-auth-service.js";
import type { SteamLoginRateLimit } from "./steam-auth-http-handler.js";
import type { SteamOpenIdChallengeBinding, SteamOpenIdVerifier } from "./steam-openid-verifier.js";

export interface SteamOpenIdChallengeStore {
  create(input: { state: string; returnTo: string; realm: string }): Promise<{
    state: string; returnTo: string; realm: string; expiresAt: string;
  }>;
  findActive(state: string): Promise<SteamOpenIdChallengeBinding | null>;
  consume(state: string): Promise<boolean>;
}

export interface SteamOpenIdHttpHandlerDependencies {
  service: Pick<SteamAuthService, "authenticateVerifiedSteamId">;
  challenges: SteamOpenIdChallengeStore;
  verifier: Pick<SteamOpenIdVerifier, "verify">;
  rateLimit: SteamLoginRateLimit;
  publicOrigin: string;
  managerOrigin: string;
  cookieName?: string;
  stateCookieName?: string;
  cookieSameSite?: "Strict" | "Lax";
}

const STEAM_ENDPOINT = "https://steamcommunity.com/openid/login";
const OPENID_NS = "http://specs.openid.net/auth/2.0";
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DEFAULT_SESSION_COOKIE = "__Host-psz_session";
const DEFAULT_STATE_COOKIE = "__Host-psz_steam_openid_state";

function exactHttpsOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== value || url.pathname !== "/" ||
      url.username || url.password || url.search || url.hash) {
    throw new TypeError("Steam OpenID origins must be exact HTTPS origins.");
  }
  return url.origin;
}

function stateCookie(token: string, maxAge: number, name: string, sameSite: "Strict" | "Lax"): string {
  return `${name}=${token}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=${sameSite}`;
}

function readStateCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie");
  if (header === null) return null;
  const matches = header.split(";").map(value => value.trim()).filter(value => value.startsWith(name + "="));
  if (matches.length !== 1) return null;
  const value = matches[0]!.slice(name.length + 1);
  return STATE_PATTERN.test(value) ? value : null;
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({
    Location: location,
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

function managerResultUrl(managerOrigin: string, result: "success" | "failed"): string {
  const url = new URL("/", managerOrigin);
  url.searchParams.set("steam_auth", result);
  return url.href;
}

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function sessionCookie(token: string, expiresAt: string, name: string, sameSite: "Strict" | "Lax"): string {
  if (!/^pszs_[A-Za-z0-9_-]{43}$/.test(token)) throw new TypeError("Invalid session token.");
  const expiry = new Date(expiresAt);
  if (!Number.isFinite(expiry.getTime())) throw new TypeError("Invalid session expiry.");
  const maxAge = Math.max(0, Math.floor((expiry.getTime() - Date.now()) / 1000));
  return `${name}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; Expires=${expiry.toUTCString()}; Secure; HttpOnly; SameSite=${sameSite}`;
}

function clearStateCookie(name: string): string {
  // Steam returns through a top-level cross-site GET; Lax is required for this one-use cookie.
  return `${name}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; HttpOnly; SameSite=Lax`;
}

/** Browser-only Steam OpenID start and callback endpoints. */
export function createSteamOpenIdHttpHandler(dependencies: SteamOpenIdHttpHandlerDependencies) {
  const publicOrigin = exactHttpsOrigin(dependencies.publicOrigin);
  const managerOrigin = exactHttpsOrigin(dependencies.managerOrigin);
  const cookieName = dependencies.cookieName ?? DEFAULT_SESSION_COOKIE;
  const stateCookieName = dependencies.stateCookieName ?? DEFAULT_STATE_COOKIE;
  const sameSite = dependencies.cookieSameSite ?? "Lax";
  if (!/^__Host-[A-Za-z0-9_-]{1,48}$/.test(cookieName) ||
      !/^__Host-[A-Za-z0-9_-]{1,48}$/.test(stateCookieName) ||
      cookieName === stateCookieName) {
    throw new TypeError("Steam OpenID cookies must use distinct __Host- names.");
  }

  const callbackPath = "/v1/auth/steam/openid/callback";
  const startPath = "/v1/auth/steam/openid/start";

  return async function handleSteamOpenIdRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== "https:" || url.origin !== publicOrigin) return jsonError(400, "HTTPS_REQUIRED");
    if (request.method !== "GET") return jsonError(405, "METHOD_NOT_ALLOWED");

    if (url.pathname === startPath) {
      if (url.search !== "") return jsonError(400, "INVALID_REQUEST");
      const origin = request.headers.get("origin");
      const referer = request.headers.get("referer");
      let initiatingOrigin = origin;
      if (initiatingOrigin === null && referer) {
        try { initiatingOrigin = new URL(referer).origin; } catch { return jsonError(403, "ORIGIN_NOT_ALLOWED"); }
      }
      if (initiatingOrigin !== managerOrigin ||
          request.headers.get("sec-fetch-site") === "cross-site") {
        return jsonError(403, "ORIGIN_NOT_ALLOWED");
      }

      let allowed: boolean;
      try { allowed = await dependencies.rateLimit.consume(request); }
      catch { return jsonError(503, "RATE_LIMIT_UNAVAILABLE"); }
      if (!allowed) return jsonError(429, "RATE_LIMITED");

      const state = randomBytes(32).toString("base64url");
      const returnUrl = new URL(callbackPath, publicOrigin);
      returnUrl.searchParams.set("state", state);
      const realm = `${publicOrigin}/`;
      try {
        await dependencies.challenges.create({ state, returnTo: returnUrl.href, realm });
      } catch {
        return jsonError(503, "AUTHENTICATION_UNAVAILABLE");
      }

      const steamUrl = new URL(STEAM_ENDPOINT);
      steamUrl.searchParams.set("openid.ns", OPENID_NS);
      steamUrl.searchParams.set("openid.mode", "checkid_setup");
      steamUrl.searchParams.set("openid.return_to", returnUrl.href);
      steamUrl.searchParams.set("openid.realm", realm);
      steamUrl.searchParams.set("openid.identity", "http://specs.openid.net/auth/2.0/identifier_select");
      steamUrl.searchParams.set("openid.claimed_id", "http://specs.openid.net/auth/2.0/identifier_select");
      return new Response(null, {
        status: 302,
        headers: {
          Location: steamUrl.href,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "Set-Cookie": stateCookie(state, 300, stateCookieName, "Lax"),
        },
      });
    }

    if (url.pathname !== callbackPath) return jsonError(404, "NOT_FOUND");
    const expiredStateCookie = clearStateCookie(stateCookieName);
    const fail = () => redirect(managerResultUrl(managerOrigin, "failed"), [expiredStateCookie]);

    const stateValues = url.searchParams.getAll("state");
    const state = stateValues.length === 1 ? stateValues[0] : null;
    const cookieState = readStateCookie(request, stateCookieName);
    const keys = [...url.searchParams.keys()];
    if (!state || !STATE_PATTERN.test(state) || cookieState !== state ||
        keys.length > 65 || new Set(keys).size !== keys.length ||
        keys.some(key => key !== "state" && !key.startsWith("openid."))) return fail();

    let allowed: boolean;
    try { allowed = await dependencies.rateLimit.consume(request); }
    catch { return redirect(managerResultUrl(managerOrigin, "failed"), [expiredStateCookie]); }
    if (!allowed) return fail();

    let challenge: SteamOpenIdChallengeBinding | null;
    try { challenge = await dependencies.challenges.findActive(state); }
    catch { return redirect(managerResultUrl(managerOrigin, "failed"), [expiredStateCookie]); }
    if (!challenge) return fail();

    const assertion = new URLSearchParams();
    for (const [key, value] of url.searchParams) {
      if (key.startsWith("openid.")) assertion.append(key, value);
    }
    let verified: Awaited<ReturnType<SteamOpenIdVerifier["verify"]>>;
    try { verified = await dependencies.verifier.verify(assertion, challenge); }
    catch { return redirect(managerResultUrl(managerOrigin, "failed"), [expiredStateCookie]); }
    if (verified.status !== "verified") return fail();

    let consumed: boolean;
    try { consumed = await dependencies.challenges.consume(state); }
    catch { return redirect(managerResultUrl(managerOrigin, "failed"), [expiredStateCookie]); }
    if (!consumed) return fail();

    try {
      const result = await dependencies.service.authenticateVerifiedSteamId(verified.steamId);
      if (result.status !== "authenticated") return fail();
      return redirect(managerResultUrl(managerOrigin, "success"), [
        expiredStateCookie,
        sessionCookie(result.session.token, result.session.expiresAt, cookieName, sameSite),
      ]);
    } catch {
      return redirect(managerResultUrl(managerOrigin, "failed"), [expiredStateCookie]);
    }
  };
}
