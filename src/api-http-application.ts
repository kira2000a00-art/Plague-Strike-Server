import type { AuthenticatedSessionRequest } from "./session-http-handler.js";
import type { SteamAuthHttpHandlerDependencies } from "./steam-auth-http-handler.js";
import type { SessionHttpHandlerDependencies } from "./session-http-handler.js";

export interface ApiHttpApplicationDependencies {
  steamAuth(request: Request): Promise<Response>;
  steamOpenId?(request: Request): Promise<Response>;
  mobileAuthApple?(request: Request): Promise<Response>;
  mobileAuthGoogle?(request: Request): Promise<Response>;
  sessions(request: Request): Promise<Response>;
  accountLinks(request: Request): Promise<Response>;
  reservationIssue?(request: Request): Promise<Response>;
  playerAdmissionIssue?(request: Request): Promise<Response>;
  matchAllocation?(request: Request): Promise<Response>;
  dedicatedServerMatchLifecycle?(request: Request): Promise<Response>;
  matchmakingTickets?(request: Request): Promise<Response>;
  dedicatedServerHeartbeat?(request: Request): Promise<Response>;
  dedicatedServerControl?(request: Request): Promise<Response>;
  dedicatedServerAdmission?(request: Request): Promise<Response>;
  communityAgent?(request: Request): Promise<Response>;
  authenticate(request: Request): Promise<AuthenticatedSessionRequest | null>;
  csrf: { issue(sessionBindingSecret: string): string };
  allowedOrigins: readonly string[];
  readinessCheck?: () => Promise<void>;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Pragma": "no-cache",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function parseOrigins(values: readonly string[]): Set<string> {
  if (values.length === 0) throw new TypeError("At least one explicit HTTPS origin is required.");
  const result = new Set<string>();
  for (const value of values) {
    let parsed: URL;
    try { parsed = new URL(value); } catch { throw new TypeError("Invalid allowed origin."); }
    if (parsed.protocol !== "https:" || parsed.origin !== value || parsed.pathname !== "/" ||
        parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new TypeError("Allowed origins must be exact HTTPS origins.");
    }
    result.add(parsed.origin);
  }
  return result;
}

const ALLOWED_CORS_METHODS = new Set(["GET", "POST", "PUT"]);
const ALLOWED_CORS_HEADERS = new Set(["authorization", "content-type", "x-psz-csrf"]);

function addCorsHeaders(response: Response, origin: string): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Access-Control-Allow-Credentials", "true");
  const vary = headers.get("Vary");
  headers.set("Vary", vary ? `${vary}, Origin` : "Origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function preflightResponse(request: Request, origin: string): Response {
  const method = request.headers.get("access-control-request-method")?.toUpperCase();
  if (!method || !ALLOWED_CORS_METHODS.has(method)) return json({ error: "CORS_METHOD_NOT_ALLOWED" }, 403);

  const requestedHeaders = (request.headers.get("access-control-request-headers") ?? "")
    .split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
  if (requestedHeaders.some(header => !ALLOWED_CORS_HEADERS.has(header))) {
    return json({ error: "CORS_HEADER_NOT_ALLOWED" }, 403);
  }

  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "GET, POST, PUT",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, X-PSZ-CSRF",
      "Access-Control-Max-Age": "600",
      Vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
    },
  });
}

/**
 * One Fetch API application router for authentication, session management and
 * platform-account linking. It does not create a listener or configure secrets.
 */
export function createApiHttpApplication(dependencies: ApiHttpApplicationDependencies) {
  const allowedOrigins = parseOrigins(dependencies.allowedOrigins);

  return async function handleApiRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== "https:") return json({ error: "HTTPS_REQUIRED" }, 400);

    const isSteamOpenIdCallback = request.method === "GET" &&
      url.pathname === "/v1/auth/steam/openid/callback";
    const origin = request.headers.get("origin");
    const trustedSteamCallbackOrigin = isSteamOpenIdCallback && origin === "https://steamcommunity.com";
    if (origin !== null && !allowedOrigins.has(origin) && !trustedSteamCallbackOrigin) {
      return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    }
    if (request.method === "OPTIONS") {
      if (origin === null) return json({ error: "ORIGIN_REQUIRED" }, 403);
      return preflightResponse(request, origin);
    }
    const finish = (response: Response) => origin === null || isSteamOpenIdCallback
      ? response
      : addCorsHeaders(response, origin);

    if (url.pathname === "/health/ready") {
      if (request.method !== "GET") return finish(json({ error: "METHOD_NOT_ALLOWED" }, 405));
      if (!dependencies.readinessCheck) return finish(json({ status: "not_ready" }, 503));
      try {
        await dependencies.readinessCheck();
        return finish(json({ status: "ready" }, 200));
      } catch {
        return finish(json({ status: "not_ready" }, 503));
      }
    }

    if (url.pathname === "/health/live") {
      if (request.method !== "GET") return finish(json({ error: "METHOD_NOT_ALLOWED" }, 405));
      return finish(json({ status: "ok" }, 200));
    }

    if (url.pathname === "/v1/session/csrf") {
      if (request.method !== "GET") return finish(json({ error: "METHOD_NOT_ALLOWED" }, 405));
      if (origin === null) return finish(json({ error: "ORIGIN_NOT_ALLOWED" }, 403));
      if (request.headers.get("sec-fetch-site") === "cross-site") return finish(json({ error: "CROSS_SITE_REQUEST_REJECTED" }, 403));
      if (request.headers.has("authorization")) return finish(json({ error: "COOKIE_SESSION_REQUIRED" }, 400));
      let session: AuthenticatedSessionRequest | null;
      try { session = await dependencies.authenticate(request); }
      catch { return finish(json({ error: "AUTHENTICATION_UNAVAILABLE" }, 503)); }
      if (!session || session.transport !== "cookie" ||
          typeof session.sessionBindingSecret !== "string" ||
          !/^[a-f0-9]{64}$/.test(session.sessionBindingSecret)) {
        return finish(json({ error: "AUTHENTICATION_REQUIRED" }, 401));
      }
      return finish(json({ csrfToken: dependencies.csrf.issue(session.sessionBindingSecret) }, 200));
    }

    if (url.pathname.startsWith("/v1/community-agent/") || url.pathname === "/v1/community-servers/owned" || /^\/v1\/community-servers\/[0-9a-f-]{36}\/listing$/i.test(url.pathname)) {
      if (!dependencies.communityAgent) return finish(json({ error: "NOT_FOUND" }, 404));
      return finish(await dependencies.communityAgent(request));
    }

    if (url.pathname === "/internal/servers/heartbeat") {
      if (!dependencies.dedicatedServerHeartbeat) return finish(json({ error: "NOT_FOUND" }, 404));
      return finish(await dependencies.dedicatedServerHeartbeat(request));
    }

    if (url.pathname.startsWith("/internal/servers/") || url.pathname.startsWith("/internal/provider-operations/") || url.pathname.startsWith("/internal/provider-workers/") || url.pathname.startsWith("/internal/provider-provisioning/")) {
      if (!dependencies.dedicatedServerControl) return finish(json({ error: "NOT_FOUND" }, 404));
      return finish(await dependencies.dedicatedServerControl(request));
    }

    if (url.pathname === "/v1/matchmaking/tickets" || url.pathname.startsWith("/v1/matchmaking/tickets/")) {
      if (!dependencies.matchmakingTickets) return finish(json({ error: "NOT_FOUND" }, 404));
      return finish(await dependencies.matchmakingTickets(request));
    }

    if (url.pathname === "/internal/matches/lifecycle") {
      if (!dependencies.dedicatedServerMatchLifecycle) return finish(json({ error: "NOT_FOUND" }, 404));
      return finish(await dependencies.dedicatedServerMatchLifecycle(request));
    }

    if (url.pathname === "/internal/matches/allocate") {
      if (!dependencies.matchAllocation) return finish(json({ error: "NOT_FOUND" }, 404));
      return finish(await dependencies.matchAllocation(request));
    }

    if (url.pathname === "/internal/admission/redeem") {
      if (!dependencies.dedicatedServerAdmission) return finish(json({ error: "NOT_FOUND" }, 404));
      return finish(await dependencies.dedicatedServerAdmission(request));
    }

    if (url.pathname === "/v1/admission/grant") {
      if (!dependencies.playerAdmissionIssue) return finish(json({ error: "NOT_FOUND" }, 404));
      return finish(await dependencies.playerAdmissionIssue(request));
    }

    if (url.pathname === "/internal/reservations") {
      if (!dependencies.reservationIssue) return finish(json({ error: "NOT_FOUND" }, 404));
      return finish(await dependencies.reservationIssue(request));
    }

    if (url.pathname === "/v1/auth/steam/openid/start" || url.pathname === "/v1/auth/steam/openid/callback") {
      if (!dependencies.steamOpenId) return finish(json({ error: "NOT_FOUND" }, 404));
      return finish(await dependencies.steamOpenId(request));
    }
    if (url.pathname === "/v1/auth/steam") return finish(await dependencies.steamAuth(request));
    if (url.pathname.startsWith("/v1/auth/apple")) {
      if (!dependencies.mobileAuthApple) return finish(json({ error: "NOT_FOUND" }, 404));
      return finish(await dependencies.mobileAuthApple(request));
    }
    if (url.pathname.startsWith("/v1/auth/google")) {
      if (!dependencies.mobileAuthGoogle) return finish(json({ error: "NOT_FOUND" }, 404));
      return finish(await dependencies.mobileAuthGoogle(request));
    }
    if (url.pathname.startsWith("/v1/session/")) return finish(await dependencies.sessions(request));
    if (url.pathname === "/v1/account-links" || url.pathname.startsWith("/v1/account-links/")) return finish(await dependencies.accountLinks(request));
    return finish(json({ error: "NOT_FOUND" }, 404));
  };
}
