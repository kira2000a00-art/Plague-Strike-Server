import type { AuthenticatedSessionRequest } from "./session-http-handler.js";
import type { CommunityAgentOperation, PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACCOUNT = /^[A-Za-z0-9._:-]{1,256}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_BODY_BYTES = 16 * 1024;

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      pragma: "no-cache",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cross-origin-resource-policy": "same-origin",
    },
  });
}

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return null;
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) return null;
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) { await reader.cancel().catch(() => undefined); return null; }
      chunks.push(value);
    }
  } catch { await reader.cancel().catch(() => undefined); return null; }
  if (total === 0) return null;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown> : null;
  } catch { return null; }
}

function getClientRateLimitKey(
  request: Request, accountId: string,
  resolveTrustedClientKey: (request: Request) => string,
): string {
  try {
    const key = resolveTrustedClientKey(request);
    if (typeof key === "string" && key.length >= 1 && key.length <= 512) return "trusted-client:" + key;
  } catch {
    // A trusted client identifier is optional; account-level throttling remains mandatory.
  }
  return "account-fallback:" + accountId;
}

function validParameters(operation: CommunityAgentOperation, parameters: unknown): parameters is Record<string, unknown> {
  if (parameters === undefined) return operation === "server.start" || operation === "server.status.refresh";
  if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) return false;
  const value = parameters as Record<string, unknown>;
  const keys = Object.keys(value);
  if (operation === "server.start" || operation === "server.status.refresh") return keys.length === 0;
  if (operation === "server.stop" || operation === "server.restart") {
    return keys.length === 1 && keys[0] === "gracefulTimeoutSeconds" &&
      Number.isSafeInteger(value.gracefulTimeoutSeconds) &&
      (value.gracefulTimeoutSeconds as number) >= 1 && (value.gracefulTimeoutSeconds as number) <= 120;
  }
  return false;
}

export interface CommunityServerOwnerHttpHandlerDependencies {
  store: Pick<PostgresCommunityAgentStore, "createOwnerCommand" | "consumeRateLimit" | "listOwnedServers" | "getOwnedServer" | "revokeOwnedAgentCredential" | "rotateOwnedAgentCredential">;
  authenticate(request: Request): Promise<AuthenticatedSessionRequest | null>;
  verifyCsrf(request: Request, session: AuthenticatedSessionRequest): Promise<boolean>;
  allowedOrigins: readonly string[];
  getTrustedClientKey(request: Request): string;
}

export function createCommunityServerOwnerHttpHandler(dependencies: CommunityServerOwnerHttpHandlerDependencies) {
  const origins = new Set<string>();
  for (const value of dependencies.allowedOrigins) {
    let parsed: URL;
    try { parsed = new URL(value); } catch { throw new TypeError("Invalid Community Server Owner Origin allowlist."); }
    if (parsed.protocol !== "https:" || parsed.origin !== value || parsed.pathname !== "/" ||
        parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new TypeError("Community Server Owner Origins must be exact HTTPS origins.");
    }
    origins.add(parsed.origin);
  }
  if (origins.size === 0) throw new TypeError("At least one allowed HTTPS Origin is required.");

  return async function handleCommunityServerOwnerRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== "https:") return json({ error: "HTTPS_REQUIRED" }, 400);
    const listRoute = url.pathname === "/v1/community-servers";
    const detailMatch = url.pathname.match(/^\/v1\/community-servers\/([0-9a-f-]{36})$/i);
    const commandMatch = url.pathname.match(/^\/v1\/community-servers\/([0-9a-f-]{36})\/commands$/i);
    const revokeMatch = url.pathname.match(/^\/v1\/community-servers\/([0-9a-f-]{36})\/agent-credential\/revoke$/i);
    const rotateMatch = url.pathname.match(/^\/v1\/community-servers\/([0-9a-f-]{36})\/agent-credential\/rotate$/i);
    if (!listRoute && !detailMatch && !commandMatch && !revokeMatch && !rotateMatch) return json({ error: "NOT_FOUND" }, 404);
    const readOnly = listRoute || detailMatch !== null;
    if ((readOnly && request.method !== "GET") || (!readOnly && request.method !== "POST")) {
      return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    }
    if (detailMatch && !UUID.test(detailMatch[1]!)) return json({ error: "NOT_FOUND" }, 404);
    if (commandMatch && !UUID.test(commandMatch[1]!)) return json({ error: "NOT_FOUND" }, 404);
    if (revokeMatch && !UUID.test(revokeMatch[1]!)) return json({ error: "NOT_FOUND" }, 404);
    if (rotateMatch && !UUID.test(rotateMatch[1]!)) return json({ error: "NOT_FOUND" }, 404);
    const origin = request.headers.get("origin");
    if (origin !== null && !origins.has(origin)) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);

    let session: AuthenticatedSessionRequest | null;
    try { session = await dependencies.authenticate(request); }
    catch { return json({ error: "AUTHENTICATION_UNAVAILABLE" }, 503); }
    if (!session || !ACCOUNT.test(session.accountId) ||
        typeof session.sessionBindingSecret !== "string" || session.sessionBindingSecret.length < 32 ||
        (session.transport !== "cookie" && session.transport !== "bearer")) {
      return json({ error: "AUTHENTICATION_REQUIRED" }, 401);
    }
    if (!readOnly && session.transport === "cookie") {
      if (origin === null) return json({ error: "ORIGIN_REQUIRED" }, 403);
      let valid = false;
      try { valid = await dependencies.verifyCsrf(request, session); }
      catch { return json({ error: "CSRF_VALIDATION_UNAVAILABLE" }, 503); }
      if (!valid) return json({ error: "CSRF_REJECTED" }, 403);
    }

    if (readOnly) {
      try {
        if (listRoute) {
          const rawLimit = url.searchParams.get("limit");
          const limit = rawLimit === null ? 50 : Number(rawLimit);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
            return json({ error: "INVALID_LIMIT" }, 400);
          }
          const servers = await dependencies.store.listOwnedServers(session.accountId, limit);
          return json({ servers }, 200);
        }
        const server = await dependencies.store.getOwnedServer(session.accountId, detailMatch![1]!);
        return server ? json({ server }, 200) : json({ error: "COMMUNITY_SERVER_NOT_FOUND" }, 404);
      } catch {
        return json({ error: "COMMUNITY_SERVER_QUERY_UNAVAILABLE" }, 503);
      }
    }

    if (revokeMatch || rotateMatch) {
      const body = await readJson(request);
      if (!body || body.confirm !== true ||
          Object.keys(body).some(key => key !== "confirm" && key !== "agentCredential") ||
          (revokeMatch && Object.keys(body).length !== 1) ||
          (rotateMatch && (Object.keys(body).length !== 2 || typeof body.agentCredential !== "string" ||
            !/^psza_[A-Za-z0-9_-]{43}$/.test(body.agentCredential)))) {
        return json({ error: "INVALID_REQUEST_BODY" }, 400);
      }
      const clientKey = getClientRateLimitKey(request, session.accountId, dependencies.getTrustedClientKey);
      const action = revokeMatch ? "owner_credential_revoke" : "owner_credential_rotate";
      const accountLimit = revokeMatch ? 5 : 3;
      const clientLimit = revokeMatch ? 10 : 6;
      const idempotencyKey = request.headers.get("idempotency-key");
      if (rotateMatch && (!idempotencyKey || !IDEMPOTENCY_KEY.test(idempotencyKey))) {
        return json({ error: "IDEMPOTENCY_KEY_REQUIRED" }, 400);
      }
      try {
        const accountAllowed = await dependencies.store.consumeRateLimit({
          scopeType: "account", scopeValue: session.accountId, action, maxRequests: accountLimit,
        });
        const clientAllowed = accountAllowed && await dependencies.store.consumeRateLimit({
          scopeType: "client", scopeValue: clientKey, action, maxRequests: clientLimit,
        });
        if (!accountAllowed || !clientAllowed) return json({ error: "RATE_LIMITED" }, 429);
        if (revokeMatch) {
          const result = await dependencies.store.revokeOwnedAgentCredential({
            accountId: session.accountId, communityServerId: revokeMatch[1]!,
          });
          return json({ status: result.status, cancelledCommands: result.cancelledCommands,
            activeCommandOutcome: "unknown_for_delivered_or_running" }, 200);
        }
        const result = await dependencies.store.rotateOwnedAgentCredential({
          accountId: session.accountId, communityServerId: rotateMatch![1]!,
          idempotencyKey: idempotencyKey!, agentCredential: body.agentCredential as string,
        });
        if (result.status === "conflict") return json({ error: "IDEMPOTENCY_KEY_CONFLICT" }, 409);
        if (result.status === "superseded") return json({
          status: "superseded", credentialId: result.credentialId,
          error: "ROTATION_CREDENTIAL_SUPERSEDED", cancelledCommands: result.cancelledCommands,
        }, 409);
        return json({ status: result.status, credentialId: result.credentialId,
          cancelledCommands: result.cancelledCommands }, result.status === "rotated" ? 201 : 200);
      } catch (error) {
        if (error instanceof Error && error.message === "COMMUNITY_SERVER_NOT_FOUND") {
          return json({ error: "COMMUNITY_SERVER_NOT_FOUND" }, 404);
        }
        if (error instanceof TypeError) return json({ error: "INVALID_REQUEST_BODY" }, 400);
        return json({ error: "COMMUNITY_SERVER_CREDENTIAL_OPERATION_UNAVAILABLE" }, 503);
      }
    }

    const idempotencyKey = request.headers.get("idempotency-key");
    if (!idempotencyKey || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      return json({ error: "IDEMPOTENCY_KEY_REQUIRED" }, 400);
    }
    const value = await readJson(request);
    if (!value || Object.keys(value).some(key => !["operation", "parameters"].includes(key)) ||
        typeof value.operation !== "string" ||
        !["server.start", "server.stop", "server.restart", "server.status.refresh"].includes(value.operation) ||
        !validParameters(value.operation as CommunityAgentOperation, value.parameters)) {
      return json({ error: "INVALID_REQUEST_BODY" }, 400);
    }

    const clientKey = getClientRateLimitKey(request, session.accountId, dependencies.getTrustedClientKey);

    try {
      const accountAllowed = await dependencies.store.consumeRateLimit({
        scopeType: "account", scopeValue: session.accountId, action: "owner_command", maxRequests: 30,
      });
      const clientAllowed = accountAllowed && await dependencies.store.consumeRateLimit({
        scopeType: "client", scopeValue: clientKey, action: "owner_command", maxRequests: 60,
      });
      if (!accountAllowed || !clientAllowed) return json({ error: "RATE_LIMITED" }, 429);

      const result = await dependencies.store.createOwnerCommand({
        accountId: session.accountId,
        communityServerId: commandMatch![1]!,
        idempotencyKey,
        operation: value.operation as CommunityAgentOperation,
        ...(value.parameters === undefined ? {} : { parameters: value.parameters as Record<string, unknown> }),
      });
      if (result.status === "conflict") return json({ error: "IDEMPOTENCY_KEY_CONFLICT" }, 409);
      return json({ commandId: result.commandId, status: result.status }, result.status === "queued" ? 202 : 200);
    } catch (error) {
      if (error instanceof TypeError) return json({ error: "INVALID_REQUEST_BODY" }, 400);
      if (error instanceof Error && error.message === "COMMUNITY_SERVER_NOT_FOUND") {
        return json({ error: "COMMUNITY_SERVER_NOT_FOUND" }, 404);
      }
      return json({ error: "COMMUNITY_SERVER_COMMAND_UNAVAILABLE" }, 503);
    }
  };
}
