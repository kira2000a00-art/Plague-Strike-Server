import type { createReservationIssueGateway } from "./reservation-issue-gateway.js";

const MAX_BODY_BYTES = 16 * 1024;

async function readBoundedBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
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

/**
 * HTTP adapter for the private service-to-service reservation gateway.
 * It deliberately has no browser CORS/preflight behavior and never logs proof
 * material or returned admission tokens.
 */
export function createReservationIssueHttpHandler(dependencies: {
  gateway: ReturnType<typeof createReservationIssueGateway>;
}) {
  return async function handleReservationIssue(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    }
    if (request.headers.has("origin")) {
      return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    }

    const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") {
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
    if (declaredLength !== null && (!/^\\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BODY_BYTES)) {
      return json({ error: "INVALID_REQUEST_BODY" }, 400);
    }
    const body = await readBoundedBody(request, MAX_BODY_BYTES);
    if (!body || body.byteLength === 0) {
      return json({ error: "INVALID_REQUEST_BODY" }, 400);
    }

    const url = new URL(request.url);
    const result = await dependencies.gateway.issue({
      method: request.method,
      path: url.pathname + url.search,
      body,
      headers: { keyId, timestamp, nonce, signature },
    });

    if (result.status === "issued") {
      return json({
        reservationId: result.reservationId,
        token: result.token,
        expiresAtSeconds: result.expiresAtSeconds,
      }, 200);
    }
    if (result.status === "allocation_request_conflict") {
      return json({ error: "ALLOCATION_REQUEST_CONFLICT" }, 409);
    }

    switch (result.reason) {
      case "invalid": return json({ error: "SERVICE_AUTH_INVALID" }, 401);
      case "expired": return json({ error: "SERVICE_AUTH_EXPIRED" }, 401);
      case "forbidden": return json({ error: "SERVICE_PERMISSION_DENIED" }, 403);
      case "replayed": return json({ error: "SERVICE_REQUEST_REPLAYED" }, 409);
      case "unavailable": return json({ error: "RESERVATION_ISSUANCE_UNAVAILABLE" }, 503);
    }
  };
}
