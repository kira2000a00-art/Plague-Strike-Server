import type { MatchLifecycleCommand, MatchLifecycleResult } from "./postgres-match-lifecycle-store.js";

const MAX_BODY_BYTES = 4096;
const TOKEN_PATTERN = /^pszsrv_[A-Za-z0-9_-]{43}$/;
const PROCESS_CREDENTIAL_PATTERN = /^pszproc_[A-Za-z0-9_-]{43}$/;
const MATCH_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function readBoundedBody(request: Request): Promise<Uint8Array | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return null;
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      pragma: "no-cache",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

function parseCommand(value: unknown): MatchLifecycleCommand | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const commonValid = typeof record.matchId === "string" && MATCH_ID_PATTERN.test(record.matchId) &&
    Number.isSafeInteger(record.processGeneration) && (record.processGeneration as number) >= 1 &&
    Number.isSafeInteger(record.sequence) && (record.sequence as number) >= 0;
  if (!commonValid) return null;
  if (record.event === "started" || record.event === "renew") {
    if (Object.keys(record).sort().join(",") !== "event,matchId,processGeneration,sequence") return null;
    return record as unknown as MatchLifecycleCommand;
  }
  if (record.event === "completed" &&
      Object.keys(record).sort().join(",") === "event,matchId,outcome,processGeneration,sequence" &&
      ["team_0_win", "team_1_win", "draw", "no_contest"].includes(String(record.outcome))) {
    return record as unknown as MatchLifecycleCommand;
  }
  return null;
}

export function createDedicatedServerMatchLifecycleHttpHandler(dependencies: {
  store: {
    recordLifecycleEvent(
      heartbeatToken: string,
      processCredential: string,
      command: MatchLifecycleCommand,
    ): Promise<MatchLifecycleResult>;
  };
}) {
  return async function handleDedicatedServerMatchLifecycle(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    if (request.headers.has("origin")) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return json({ error: "UNSUPPORTED_MEDIA_TYPE" }, 415);
    }

    const authorization = request.headers.get("authorization") ?? "";
    const token = /^Bearer (pszsrv_[A-Za-z0-9_-]{43})$/.exec(authorization)?.[1];
    if (!token || !TOKEN_PATTERN.test(token)) return json({ error: "SERVER_CREDENTIAL_REQUIRED" }, 401);
    const processCredential = request.headers.get("x-psz-process-credential");
    if (!processCredential || !PROCESS_CREDENTIAL_PATTERN.test(processCredential)) {
      return json({ error: "SERVER_PROCESS_CREDENTIAL_REQUIRED" }, 401);
    }

    const declaredLength = request.headers.get("content-length");
    if (declaredLength !== null &&
        (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BODY_BYTES)) {
      return json({ error: "INVALID_MATCH_LIFECYCLE_EVENT" }, 400);
    }
    const body = await readBoundedBody(request);
    if (!body || body.byteLength === 0) return json({ error: "INVALID_MATCH_LIFECYCLE_EVENT" }, 400);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return json({ error: "INVALID_MATCH_LIFECYCLE_EVENT" }, 400);
    }
    const command = parseCommand(parsed);
    if (!command) return json({ error: "INVALID_MATCH_LIFECYCLE_EVENT" }, 400);

    let result: MatchLifecycleResult;
    try {
      result = await dependencies.store.recordLifecycleEvent(token, processCredential, command);
    } catch {
      return json({ error: "MATCH_LIFECYCLE_UNAVAILABLE" }, 503);
    }
    switch (result.status) {
      case "server_not_found": return json({ error: "SERVER_CREDENTIAL_INVALID" }, 401);
      case "stale_process": return json({ error: "SERVER_PROCESS_STALE" }, 409);
      case "server_not_ready": return json({ error: "SERVER_NOT_ACTIVE" }, 409);
      case "match_not_found": return json({ error: "MATCH_NOT_FOUND" }, 404);
      case "match_conflict": return json({ error: "MATCH_STATE_CONFLICT" }, 409);
      case "replayed": return json({ error: "MATCH_LIFECYCLE_REPLAYED" }, 409);
      case "accepted":
        return json({
          status: result.event,
          matchId: command.matchId,
          ...(result.leaseExpiresAt ? { leaseExpiresAt: result.leaseExpiresAt } : {}),
          ...(result.outcome ? { outcome: result.outcome } : {}),
          idempotent: result.idempotent,
        }, 200);
    }
  };
}
