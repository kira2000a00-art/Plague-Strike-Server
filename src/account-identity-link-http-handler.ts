import { createHash } from "node:crypto";
import {
  AccountLinkProofError,
  type AccountIdentityLinkingService,
  type AccountLinkProvider,
} from "./account-identity-linking.js";

export interface AuthenticatedAccountLinkSession {
  /** Canonical account ID loaded from the server-side authenticated session. */
  accountId: string;
  /** High-entropy server-side session identifier; never read from request JSON. */
  sessionBindingSecret: string;
  /** Set only by the authenticator after choosing exactly one credential transport. */
  transport: "cookie" | "bearer";
}

export interface AccountLinkRateLimit {
  /** Must be atomic/shared across backend instances in production. */
  consume(input: {
    accountId: string;
    action: "start" | "finish";
    request: Request;
  }): Promise<boolean>;
}

export interface AccountLinkHttpHandlerDependencies {
  service: Pick<AccountIdentityLinkingService, "start" | "finish"> & Partial<Pick<AccountIdentityLinkingService, "list" | "startUnlink" | "finishUnlink">>;
  authenticate(request: Request): Promise<AuthenticatedAccountLinkSession | null>;
  /** Must validate the application's CSRF token against the authenticated session. */
  verifyCsrf(request: Request, session: AuthenticatedAccountLinkSession): Promise<boolean>;
  rateLimit: AccountLinkRateLimit;
  allowedOrigins: readonly string[];
  /** Providers are enabled only when a concrete verifier is configured. */
  enabledProviders: readonly AccountLinkProvider[];
}

const ACCOUNT_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const SESSION_SECRET_MIN = 32;
const MAX_BODY_BYTES = 16 * 1024;
const CHALLENGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

async function readBoundedBody(request: Request): Promise<string> {
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") throw new TypeError("Content-Type must be application/json.");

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
        await reader.cancel();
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
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new TypeError("Request body must be valid UTF-8.");
  }
}

function parseJsonObject(raw: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new TypeError("Request body must be valid JSON."); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Request body must be a JSON object.");
  }
  return value as Record<string, unknown>;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  return actual.length === wanted.length && actual.every((key, index) => key === wanted[index]);
}

function validProvider(value: unknown, enabled: ReadonlySet<AccountLinkProvider>): value is AccountLinkProvider {
  return (value === "steam" || value === "eos" || value === "apple" || value === "google") && enabled.has(value);
}

function errorResponse(error: unknown): Response {
  if (error instanceof AccountLinkProofError) {
    return error.reason === "invalid"
      ? json({ error: "PLATFORM_PROOF_INVALID" }, 401)
      : json({ error: "PLATFORM_PROVIDER_UNAVAILABLE" }, 503);
  }
  if (error instanceof RangeError) return json({ error: "BODY_TOO_LARGE" }, 413);
  if (error instanceof TypeError) {
    return json({ error: "INVALID_REQUEST", message: error.message }, 400);
  }
  return json({ error: "ACCOUNT_LINK_UNAVAILABLE" }, 503);
}

/**
 * Framework-neutral authenticated HTTP adapter for account linking.
 *
 * The caller must supply a real session authenticator, CSRF verifier, and a
 * shared atomic rate limiter. Account IDs and session bindings are derived
 * exclusively from the authenticated server-side session.
 */
export function createAccountIdentityLinkHttpHandler(
  dependencies: AccountLinkHttpHandlerDependencies,
) {
  const allowedOrigins = parseAllowedOrigins(dependencies.allowedOrigins);
  const enabledProviders = new Set(dependencies.enabledProviders);
  if (enabledProviders.size === 0) throw new TypeError("At least one verified platform provider must be enabled.");

  return async function handleAccountLinkRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const listRoute = url.pathname === "/v1/account-links";
    const startRoute = url.pathname === "/v1/account-links/challenges";
    const finishMatch = /^\/v1\/account-links\/challenges\/([^/]+)\/complete$/.exec(url.pathname);
    const unlinkStartRoute = url.pathname === "/v1/account-links/unlink-challenges";
    const unlinkFinishMatch = /^\/v1\/account-links\/unlink-challenges\/([^/]+)\/complete$/.exec(url.pathname);
    if (!listRoute && !startRoute && !finishMatch && !unlinkStartRoute && !unlinkFinishMatch) {
      return json({ error: "NOT_FOUND" }, 404);
    }
    if (listRoute ? request.method !== "GET" : request.method !== "POST") {
      return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    }

    const origin = request.headers.get("origin");
    if (origin !== null && !allowedOrigins.has(origin)) {
      return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    }

    let session: AuthenticatedAccountLinkSession | null;
    try {
      session = await dependencies.authenticate(request);
    } catch {
      return json({ error: "AUTHENTICATION_UNAVAILABLE" }, 503);
    }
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

    if (listRoute) {
      if (!dependencies.service.list) return json({ error: "IDENTITY_LIST_UNAVAILABLE" }, 503);
      try {
        const identities = await dependencies.service.list(session.accountId);
        return json({ identities }, 200);
      } catch {
        return json({ error: "IDENTITY_LIST_UNAVAILABLE" }, 503);
      }
    }

    const action = startRoute || unlinkStartRoute ? "start" : "finish";
    let allowed: boolean;
    try {
      allowed = await dependencies.rateLimit.consume({ accountId: session.accountId, action, request });
    } catch {
      return json({ error: "RATE_LIMIT_UNAVAILABLE" }, 503);
    }
    if (!allowed) return json({ error: "RATE_LIMITED" }, 429);

    let body: Record<string, unknown>;
    try { body = parseJsonObject(await readBoundedBody(request)); }
    catch (error) { return errorResponse(error); }

    const sessionBindingHash = createHash("sha256")
      .update(session.sessionBindingSecret, "utf8")
      .digest("hex");

    if (startRoute || unlinkStartRoute) {
      if (!hasExactKeys(body, ["provider"]) || !validProvider(body.provider, enabledProviders)) {
        return json({ error: "INVALID_REQUEST", message: "A configured provider is required." }, 400);
      }
      try {
        const input = {
          accountId: session.accountId,
          sessionBindingHash,
          provider: body.provider,
        };
        if (unlinkStartRoute) {
          if (!dependencies.service.startUnlink) return json({ error: "IDENTITY_UNLINK_UNAVAILABLE" }, 503);
          const result = await dependencies.service.startUnlink(input);
          return json(result, 201);
        }
        const result = await dependencies.service.start(input);
        return json(result, 201);
      } catch {
        return json({ error: "ACCOUNT_LINK_UNAVAILABLE" }, 503);
      }
    }

    const challengeId = (unlinkFinishMatch ?? finishMatch)?.[1] ?? "";
    if (!CHALLENGE_ID_PATTERN.test(challengeId) ||
        !hasExactKeys(body, ["provider", "challengeToken", "platformProof"]) ||
        !validProvider(body.provider, enabledProviders) ||
        typeof body.challengeToken !== "string" ||
        typeof body.platformProof !== "string") {
      return json({ error: "INVALID_REQUEST" }, 400);
    }

    const provider = body.provider;

    try {
      const input = {
        accountId: session.accountId,
        sessionBindingHash,
        challengeId,
        challengeToken: body.challengeToken,
        provider,
        platformProof: body.platformProof,
      };
      if (unlinkFinishMatch) {
        if (!dependencies.service.finishUnlink) return json({ error: "IDENTITY_UNLINK_UNAVAILABLE" }, 503);
        const result = await dependencies.service.finishUnlink(input);
        if (result.status === "unlinked") return json({ status: "unlinked" }, 200);
        if (result.status === "last_identity") return json({ error: "LAST_SIGN_IN_IDENTITY" }, 409);
        if (result.status === "steam_inventory_present") return json({ error: "STEAM_INVENTORY_MUST_BE_RESOLVED_BEFORE_UNLINK" }, 409);
        if (result.status === "identity_missing") return json({ error: "IDENTITY_NOT_LINKED" }, 404);
        return json({ error: "CHALLENGE_INVALID_OR_EXPIRED" }, 409);
      }
      const result = await dependencies.service.finish(input);
      if (result.status === "linked") return json({ status: "linked" }, 200);
      if (result.status === "identity_conflict") return json({ error: "IDENTITY_CONFLICT" }, 409);
      return json({ error: "CHALLENGE_INVALID_OR_EXPIRED" }, 409);
    } catch (error) {
      return errorResponse(error);
    }
  };
}
