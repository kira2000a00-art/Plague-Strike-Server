import type { AuthenticatedSessionRequest } from "./session-http-handler.js";
import type {
  EnqueueMatchmakingTicketCommand, MatchmakingRegion, PostgresMatchmakingTicketStore,
} from "./postgres-matchmaking-ticket-store.js";

const REGIONS = new Set<MatchmakingRegion>([
  "europe", "north_america", "south_america", "asia", "oceania", "middle_east", "africa",
]);
const ACCOUNT = /^[A-Za-z0-9._:-]{1,256}$/;
const REQUEST = /^[A-Za-z0-9._:-]{1,128}$/;
const PLAYLIST = /^[A-Za-z0-9._-]{1,64}$/;
const BUILD = /^[A-Za-z0-9._+-]{1,128}$/;
const MAX_BODY_BYTES = 4096;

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

async function readJson(request: Request): Promise<unknown | null> {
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
  if (!total) return null;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { return null; }
}

export function createMatchmakingTicketHttpHandler(dependencies: {
  authenticate(request: Request): Promise<AuthenticatedSessionRequest | null>;
  verifyCsrf(request: Request, session: AuthenticatedSessionRequest): Promise<boolean>;
  rateLimit: {
    consume(input: { accountId: string; action: "matchmaking"; request: Request }): Promise<boolean>;
  };
  allowedOrigins: readonly string[];
  store: Pick<PostgresMatchmakingTicketStore, "enqueue" | "findCurrent" | "cancel">;
}) {
  const origins = new Set<string>();
  for (const value of dependencies.allowedOrigins) {
    let parsed: URL;
    try { parsed = new URL(value); } catch { throw new TypeError("Invalid matchmaking Origin allowlist."); }
    if (parsed.protocol !== "https:" || parsed.origin !== value || parsed.pathname !== "/" ||
        parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new TypeError("Matchmaking Origins must be exact HTTPS origins.");
    }
    origins.add(parsed.origin);
  }
  if (origins.size === 0) throw new TypeError("At least one allowed HTTPS Origin is required.");
  return async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== "https:") return json({ error: "HTTPS_REQUIRED" }, 400);
    const route = url.pathname === "/v1/matchmaking/tickets" ? "create"
      : url.pathname === "/v1/matchmaking/tickets/current" ? "current"
      : url.pathname === "/v1/matchmaking/tickets/current/cancel" ? "cancel"
      : null;
    if (!route) return json({ error: "NOT_FOUND" }, 404);
    const expectedMethod = route === "current" ? "GET" : "POST";
    if (request.method !== expectedMethod) return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    const isCreate = route === "create";
    const isCurrent = route === "current";
    const isCancel = route === "cancel";
    if (request.headers.has("origin") && !origins.has(request.headers.get("origin")!)) {
      return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    }
    let session: AuthenticatedSessionRequest | null;
    try { session = await dependencies.authenticate(request); }
    catch { return json({ error: "AUTHENTICATION_UNAVAILABLE" }, 503); }
    if (!session || !ACCOUNT.test(session.accountId) ||
        typeof session.sessionBindingSecret !== "string" || session.sessionBindingSecret.length < 32 ||
        (session.transport !== "cookie" && session.transport !== "bearer")) {
      return json({ error: "AUTHENTICATION_REQUIRED" }, 401);
    }
    if (session.transport === "cookie") {
      const origin = request.headers.get("origin");
      if (!origin) return json({ error: "ORIGIN_REQUIRED" }, 403);
      let valid = false;
      try { valid = await dependencies.verifyCsrf(request, session); }
      catch { return json({ error: "CSRF_VALIDATION_UNAVAILABLE" }, 503); }
      if (!valid) return json({ error: "CSRF_REJECTED" }, 403);
    }
    if (isCreate || isCancel) {
      if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    }
    let allowed: boolean;
    try { allowed = await dependencies.rateLimit.consume({ accountId: session.accountId, action: "matchmaking", request }); }
    catch { return json({ error: "RATE_LIMIT_UNAVAILABLE" }, 503); }
    if (!allowed) return json({ error: "RATE_LIMITED" }, 429);

    try {
      if (isCurrent) {
        if (request.body !== null) return json({ error: "REQUEST_BODY_NOT_ALLOWED" }, 400);
        const ticket = await dependencies.store.findCurrent(session.accountId);
        return json({ ticket }, 200);
      }
      if (isCancel) {
        const value = await readJson(request);
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const record = value as Record<string, unknown>;
        if (Object.keys(record).sort().join(",") !== "requestId" ||
            typeof record.requestId !== "string" || !REQUEST.test(record.requestId)) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const result = await dependencies.store.cancel(session.accountId, record.requestId);
        if (result === "not_found") return json({ error: "TICKET_NOT_FOUND" }, 404);
        if (result === "not_waiting") return json({ error: "TICKET_NOT_CANCELLABLE" }, 409);
        return json({ status: "cancelled" }, 200);
      }
      const value = await readJson(request);
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return json({ error: "INVALID_REQUEST_BODY" }, 400);
      }
      const record = value as Record<string, unknown>;
      if (Object.keys(record).sort().join(",") !== "buildId,playlist,region,requestId" ||
          typeof record.requestId !== "string" || !REQUEST.test(record.requestId) ||
          typeof record.region !== "string" || !REGIONS.has(record.region as MatchmakingRegion) ||
          typeof record.playlist !== "string" || !PLAYLIST.test(record.playlist) ||
          typeof record.buildId !== "string" || !BUILD.test(record.buildId)) {
        return json({ error: "INVALID_REQUEST_BODY" }, 400);
      }
      if (record.playlist !== "mutation-wars") {
        return json({ error: "UNSUPPORTED_PLAYLIST" }, 400);
      }
      const command: EnqueueMatchmakingTicketCommand = {
        accountId: session.accountId,
        requestId: record.requestId,
        region: record.region as MatchmakingRegion,
        playlist: record.playlist,
        buildId: record.buildId,
      };
      const result = await dependencies.store.enqueue(command);
      switch (result.status) {
        case "request_conflict":
          return json({ error: "IDEMPOTENCY_CONFLICT" }, 409);
        case "already_queued":
          return json({ status: "already_queued", ticket: result.ticket }, 409);
        case "already_in_match":
          return json({ error: "MATCH_ALREADY_ASSIGNED", matchId: result.matchId, matchStatus: result.matchStatus }, 409);
        case "created":
          return json({ status: "created", ticket: result.ticket }, 201);
        case "existing":
          return json({ status: "existing", ticket: result.ticket }, 200);
      }
    } catch {
      return json({ error: "MATCHMAKING_UNAVAILABLE" }, 503);
    }
  };
}
