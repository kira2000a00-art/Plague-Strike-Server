import type {
  DedicatedServerHeartbeat,
  HeartbeatResult,
} from "./dedicated-server-registry.js";

const MAX_BODY_BYTES = 4096;
const TOKEN_PATTERN = /^pszsrv_[A-Za-z0-9_-]{43}$/;
const PROCESS_CREDENTIAL_PATTERN = /^pszproc_[A-Za-z0-9_-]{43}$/;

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

function parseHeartbeat(value: unknown): DedicatedServerHeartbeat | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "currentPlayers,processGeneration,sequence,status" ||
      !Number.isSafeInteger(record.processGeneration) || (record.processGeneration as number) < 1 ||
      !Number.isSafeInteger(record.sequence) || (record.sequence as number) < 0 ||
      !["starting", "ready", "draining", "unhealthy"].includes(String(record.status)) ||
      !Number.isSafeInteger(record.currentPlayers) || (record.currentPlayers as number) < 0) {
    return null;
  }
  return record as unknown as DedicatedServerHeartbeat;
}

export function createDedicatedServerHeartbeatHttpHandler(dependencies: {
  registry: {
    heartbeat(token: string, processCredential: string, heartbeat: DedicatedServerHeartbeat): Promise<HeartbeatResult>;
  };
}) {
  return async function handleDedicatedServerHeartbeat(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    if (request.headers.has("origin")) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return json({ error: "UNSUPPORTED_MEDIA_TYPE" }, 415);
    }
    const authorization = request.headers.get("authorization") ?? "";
    const match = /^Bearer (pszsrv_[A-Za-z0-9_-]{43})$/.exec(authorization);
    if (!match || !TOKEN_PATTERN.test(match[1]!)) return json({ error: "SERVER_CREDENTIAL_REQUIRED" }, 401);
    const processCredential = request.headers.get("x-psz-process-credential");
    if (!processCredential || !PROCESS_CREDENTIAL_PATTERN.test(processCredential)) {
      return json({ error: "SERVER_PROCESS_CREDENTIAL_REQUIRED" }, 401);
    }

    const declaredLength = request.headers.get("content-length");
    if (declaredLength !== null &&
        (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BODY_BYTES)) {
      return json({ error: "INVALID_HEARTBEAT" }, 400);
    }
    const body = await readBoundedBody(request);
    if (!body || body.byteLength === 0) return json({ error: "INVALID_HEARTBEAT" }, 400);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return json({ error: "INVALID_HEARTBEAT" }, 400);
    }
    const heartbeat = parseHeartbeat(parsed);
    if (!heartbeat) return json({ error: "INVALID_HEARTBEAT" }, 400);

    let result: HeartbeatResult;
    try {
      result = await dependencies.registry.heartbeat(match[1]!, processCredential, heartbeat);
    } catch {
      return json({ error: "HEARTBEAT_UNAVAILABLE" }, 503);
    }
    if (result.status === "not_found") return json({ error: "SERVER_CREDENTIAL_INVALID" }, 401);
    if (result.status === "replayed") return json({ error: "HEARTBEAT_REPLAYED" }, 409);
    if (result.status === "stale_process") return json({ error: "HEARTBEAT_STALE_PROCESS" }, 409);
    return json({
      status: "accepted",
      serverInstanceId: result.serverInstanceId,
      serverStatus: result.serverStatus,
    }, 200);
  };
}
