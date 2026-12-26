import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ServiceRequestHeaders } from "./service-request-auth.js";
import type { createPlayerInventoryCommandGateway } from "./player-inventory-command-gateway.js";

const COMMAND_PATH = "/internal/inventory/commands";
const MAX_BODY_BYTES = 8 * 1024;

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "pragma": "no-cache",
    "x-content-type-options": "nosniff",
    connection: "close",
  });
  response.end(JSON.stringify(body));
}

function singleHeader(request: IncomingMessage, name: string): string | null {
  const values = request.headers[name];
  if (typeof values !== "string" || values.length === 0) return null;
  return values;
}

function serviceHeaders(request: IncomingMessage): ServiceRequestHeaders | null {
  const keyId = singleHeader(request, "x-psz-service-key-id");
  const timestamp = singleHeader(request, "x-psz-service-timestamp");
  const nonce = singleHeader(request, "x-psz-service-nonce");
  const signature = singleHeader(request, "x-psz-service-signature");
  if (!keyId || !timestamp || !nonce || !signature) return null;
  return { keyId, timestamp, nonce, signature };
}

async function readBody(request: IncomingMessage): Promise<Buffer | null> {
  const declaredLength = request.headers["content-length"];
  if (declaredLength !== undefined &&
      (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BODY_BYTES)) {
    request.resume();
    return null;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const part of request) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    total += chunk.byteLength;
    if (total > MAX_BODY_BYTES) {
      request.resume();
      return null;
    }
    chunks.push(chunk);
  }
  if (declaredLength !== undefined && total !== Number(declaredLength)) return null;
  return Buffer.concat(chunks);
}

function statusFor(reason: string): number {
  switch (reason) {
    case "invalid": return 400;
    case "expired": return 401;
    case "forbidden": return 403;
    case "replayed": return 409;
    default: return 503;
  }
}

/** Private loopback-only HTTP adapter. It accepts no browser/session authentication. */
export function createInventoryCommandHttpServer(dependencies: {
  gateway: ReturnType<typeof createPlayerInventoryCommandGateway>;
}): Server {
  return createServer({ maxHeaderSize: 8 * 1024 }, async (request, response) => {
    if (request.method !== "POST") {
      request.resume();
      json(response, 405, { error: "METHOD_NOT_ALLOWED" });
      return;
    }
    if (request.url !== COMMAND_PATH) {
      request.resume();
      json(response, 404, { error: "NOT_FOUND" });
      return;
    }
    const contentType = request.headers["content-type"];
    const contentTypeParts = typeof contentType === "string" ? contentType.split(";") : [];
    const validContentType = contentTypeParts.length <= 2 &&
      contentTypeParts[0]?.trim().toLowerCase() === "application/json" &&
      contentTypeParts.slice(1).every(value => value.trim().toLowerCase() === "charset=utf-8");
    if (!validContentType ||
        (request.headers["content-encoding"] !== undefined && request.headers["content-encoding"] !== "identity")) {
      request.resume();
      json(response, 415, { error: "UNSUPPORTED_MEDIA_TYPE" });
      return;
    }
    const headers = serviceHeaders(request);
    if (!headers) {
      request.resume();
      json(response, 400, { error: "INVALID_REQUEST" });
      return;
    }
    let body: Buffer | null;
    try { body = await readBody(request); }
    catch {
      json(response, 400, { error: "INVALID_REQUEST" });
      return;
    }
    if (body === null) {
      json(response, 413, { error: "BODY_TOO_LARGE" });
      return;
    }
    if (body.byteLength === 0) {
      json(response, 400, { error: "INVALID_BODY" });
      return;
    }

    const result = await dependencies.gateway.execute({
      method: request.method,
      path: request.url,
      body,
      headers,
    }).catch(() => ({ status: "rejected" as const, reason: "unavailable" as const }));

    if (result.status === "rejected") {
      json(response, statusFor(result.reason), { error: result.reason.toUpperCase() });
      return;
    }
    json(response, 200, result.result);
  });
}
