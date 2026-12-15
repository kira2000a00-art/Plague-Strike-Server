import type { AuthenticatedSessionRequest } from "./session-http-handler.js";
import type { SteamAuthHttpHandlerDependencies } from "./steam-auth-http-handler.js";
import type { SessionHttpHandlerDependencies } from "./session-http-handler.js";

export interface ApiHttpApplicationDependencies {
  steamAuth(request: Request): Promise<Response>;
  sessions(request: Request): Promise<Response>;
  accountLinks(request: Request): Promise<Response>;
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

/**
 * One Fetch API application router for authentication, session management and
 * platform-account linking. It does not create a listener or configure secrets.
 */
export function createApiHttpApplication(dependencies: ApiHttpApplicationDependencies) {
  const allowedOrigins = parseOrigins(dependencies.allowedOrigins);

  return async function handleApiRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== "https:") return json({ error: "HTTPS_REQUIRED" }, 400);

    if (url.pathname === "/health/ready") {
      if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
      if (!dependencies.readinessCheck) return json({ status: "not_ready" }, 503);
      try {
        await dependencies.readinessCheck();
        return json({ status: "ready" }, 200);
      } catch {
        return json({ status: "not_ready" }, 503);
      }
    }

    if (url.pathname === "/health/live") {
      if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
      return json({ status: "ok" }, 200);
    }

    if (url.pathname === "/v1/session/csrf") {
      if (request.method !== "GET") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
      const origin = request.headers.get("origin");
      if (origin === null || !allowedOrigins.has(origin)) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
      if (request.headers.get("sec-fetch-site") === "cross-site") return json({ error: "CROSS_SITE_REQUEST_REJECTED" }, 403);
      if (request.headers.has("authorization")) return json({ error: "COOKIE_SESSION_REQUIRED" }, 400);
      let session: AuthenticatedSessionRequest | null;
      try { session = await dependencies.authenticate(request); }
      catch { return json({ error: "AUTHENTICATION_UNAVAILABLE" }, 503); }
      if (!session || session.transport !== "cookie" ||
          typeof session.sessionBindingSecret !== "string" ||
          !/^[a-f0-9]{64}$/.test(session.sessionBindingSecret)) {
        return json({ error: "AUTHENTICATION_REQUIRED" }, 401);
      }
      return json({ csrfToken: dependencies.csrf.issue(session.sessionBindingSecret) }, 200);
    }

    if (url.pathname === "/v1/auth/steam") return dependencies.steamAuth(request);
    if (url.pathname.startsWith("/v1/session/")) return dependencies.sessions(request);
    if (url.pathname.startsWith("/v1/account-links/")) return dependencies.accountLinks(request);
    return json({ error: "NOT_FOUND" }, 404);
  };
}
