import type { AllocateMatchCommand, AllocateMatchResult } from "./postgres-match-allocation-store.js";
import type { createServiceRequestAuthenticator } from "./service-request-auth.js";

const MAX_BODY_BYTES = 16 * 1024;
const REGIONS = new Set([
  "europe", "north_america", "south_america", "asia", "oceania", "middle_east", "africa",
]);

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

function parseCommand(value: unknown): AllocateMatchCommand | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const expectedKeys = [
    "accountIds", "allocationRequestIds", "buildId", "expiresAtSeconds", "leaseToken", "matchId", "region",
  ];
  if (Object.keys(record).sort().join(",") !== expectedKeys.join(",")) return null;
  if (typeof record.matchId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.matchId) ||
      typeof record.leaseToken !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.leaseToken) ||
      typeof record.region !== "string" || !REGIONS.has(record.region) ||
      typeof record.buildId !== "string" || !/^[A-Za-z0-9._+-]{1,128}$/.test(record.buildId) ||
      !Number.isSafeInteger(record.expiresAtSeconds) ||
      !Array.isArray(record.accountIds) || record.accountIds.length !== 10 ||
      !Array.isArray(record.allocationRequestIds) ||
      record.allocationRequestIds.length !== record.accountIds.length) return null;
  const validIds = (values: unknown[]) => values.every(item =>
    typeof item === "string" && /^[A-Za-z0-9._:-]{1,256}$/.test(item));
  if (!validIds(record.accountIds) || !validIds(record.allocationRequestIds) ||
      new Set(record.accountIds).size !== record.accountIds.length ||
      new Set(record.allocationRequestIds).size !== record.allocationRequestIds.length) return null;
  return record as unknown as AllocateMatchCommand;
}

export function createMatchAllocationHttpHandler(dependencies: {
  authenticator: ReturnType<typeof createServiceRequestAuthenticator>;
  store: { allocateMatch(command: AllocateMatchCommand): Promise<AllocateMatchResult> };
}) {
  return async function handleMatchAllocation(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    if (request.headers.has("origin")) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return json({ error: "UNSUPPORTED_MEDIA_TYPE" }, 415);
    }

    const keyId = request.headers.get("x-psz-service-key-id");
    const timestamp = request.headers.get("x-psz-service-timestamp");
    const nonce = request.headers.get("x-psz-service-nonce");
    const signature = request.headers.get("x-psz-service-signature");
    if (!keyId || !timestamp || !nonce || !signature) {
      return json({ error: "SERVICE_AUTH_REQUIRED" }, 401);
    }

    const declaredLength = request.headers.get("content-length");
    if (declaredLength !== null &&
        (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BODY_BYTES)) {
      return json({ error: "INVALID_REQUEST_BODY" }, 400);
    }
    const body = await readBoundedBody(request);
    if (!body || body.byteLength === 0) return json({ error: "INVALID_REQUEST_BODY" }, 400);

    const url = new URL(request.url);
    const auth = await dependencies.authenticator.authenticate({
      method: request.method,
      path: url.pathname + url.search,
      body,
      headers: { keyId, timestamp, nonce, signature },
    }, "match:allocate");
    if (auth.status !== "authenticated") {
      switch (auth.status) {
        case "invalid": return json({ error: "SERVICE_AUTH_INVALID" }, 401);
        case "expired": return json({ error: "SERVICE_AUTH_EXPIRED" }, 401);
        case "forbidden": return json({ error: "SERVICE_PERMISSION_DENIED" }, 403);
        case "replayed": return json({ error: "SERVICE_REQUEST_REPLAYED" }, 409);
        case "unavailable": return json({ error: "SERVICE_AUTH_UNAVAILABLE" }, 503);
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return json({ error: "INVALID_REQUEST_BODY" }, 400);
    }
    const command = parseCommand(parsed);
    if (!command) return json({ error: "INVALID_REQUEST_BODY" }, 400);

    let result: AllocateMatchResult;
    try {
      result = await dependencies.store.allocateMatch(command);
    } catch {
      return json({ error: "ALLOCATION_UNAVAILABLE" }, 503);
    }
    if (result.status === "no_server_capacity") return json({ error: "NO_SERVER_CAPACITY" }, 409);
    if (result.status === "allocation_conflict") return json({ error: "ALLOCATION_CONFLICT" }, 409);
    return json({
      status: "allocated",
      serverInstanceId: result.serverInstanceId,
      allocations: result.allocations,
    }, 200);
  };
}
