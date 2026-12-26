import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Socket } from "node:net";

export interface NodeApiServerOptions {
  handler(request: Request): Promise<Response>;
  /** Public HTTPS origin used by clients; do not derive this from Host or forwarded headers. */
  publicOrigin: string;
  /** Must implement the deployment's trusted-proxy policy. */
  getTrustedClientKey(request: IncomingMessage, socket: Socket): string;
  maxBodyBytes?: number;
}

function validatePublicOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new TypeError("publicOrigin must be a valid HTTPS origin."); }
  if (url.protocol !== "https:" || url.origin !== value || url.pathname !== "/" ||
      url.username || url.password || url.search || url.hash) {
    throw new TypeError("publicOrigin must be an exact HTTPS origin without a path.");
  }
  return url.origin;
}

function sendJsonError(response: import("node:http").ServerResponse, status: number, code: string): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    connection: "close",
  });
  response.end(JSON.stringify({ error: code }));
}

/** Node.js HTTP listener adapter for the Fetch API application. TLS is terminated by the hosting layer. */
export function createNodeApiServer(options: NodeApiServerOptions): Server {
  const publicOrigin = validatePublicOrigin(options.publicOrigin);
  const maxBodyBytes = options.maxBodyBytes ?? 64 * 1024;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1024 || maxBodyBytes > 1024 * 1024) {
    throw new TypeError("maxBodyBytes must be from 1024 to 1048576.");
  }

  const server = createServer({ maxHeaderSize: 16 * 1024 }, async (incoming, outgoing) => {
    try {
      const method = incoming.method ?? "GET";
      if (!/^[A-Z]+$/.test(method)) {
        sendJsonError(outgoing, 400, "INVALID_METHOD");
        return;
      }
      const rawPath = incoming.url ?? "/";
      if (!rawPath.startsWith("/") || rawPath.startsWith("//")) {
        sendJsonError(outgoing, 400, "INVALID_REQUEST_TARGET");
        return;
      }
      const url = new URL(rawPath, publicOrigin);
      if (url.origin !== publicOrigin) {
        sendJsonError(outgoing, 400, "INVALID_REQUEST_TARGET");
        return;
      }

      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value === undefined || name.toLowerCase() === "x-psz-runtime-client-key") continue;
        if (Array.isArray(value)) headers.set(name, value.join(", "));
        else headers.set(name, value);
      }

      let trustedClientKey: string;
      try { trustedClientKey = options.getTrustedClientKey(incoming, incoming.socket); }
      catch { sendJsonError(outgoing, 503, "CLIENT_IDENTITY_UNAVAILABLE"); return; }
      if (typeof trustedClientKey !== "string" || trustedClientKey.length < 1 || trustedClientKey.length > 512) {
        sendJsonError(outgoing, 503, "CLIENT_IDENTITY_UNAVAILABLE");
        return;
      }
      headers.set("x-psz-runtime-client-key", trustedClientKey);

      const declaredLength = incoming.headers["content-length"];
      if (declaredLength !== undefined &&
          (!/^\d+$/.test(declaredLength) || Number(declaredLength) > maxBodyBytes)) {
        incoming.resume();
        sendJsonError(outgoing, 413, "BODY_TOO_LARGE");
        return;
      }

      const chunks: Buffer[] = [];
      let total = 0;
      let tooLarge = false;
      if (method !== "GET" && method !== "HEAD") {
        for await (const part of incoming) {
          const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
          total += chunk.byteLength;
          if (total > maxBodyBytes) {
            tooLarge = true;
            continue;
          }
          if (!tooLarge) chunks.push(chunk);
        }
      }
      if (tooLarge) {
        sendJsonError(outgoing, 413, "BODY_TOO_LARGE");
        return;
      }

      const body = chunks.length > 0 ? new Blob([Buffer.concat(chunks)]) : undefined;
      const abortController = new AbortController();
      const onIncomingAborted = () => abortController.abort();
      const onOutgoingClose = () => {
        if (!outgoing.writableEnded) abortController.abort();
      };
      incoming.once("aborted", onIncomingAborted);
      outgoing.once("close", onOutgoingClose);
      try {
        const request = new Request(url, {
          method, headers, signal: abortController.signal, ...(body ? { body } : {}),
        });
        const response = await options.handler(request);
        if (abortController.signal.aborted || outgoing.destroyed) return;
        outgoing.statusCode = response.status;
        response.headers.forEach((value, name) => {
          if (name.toLowerCase() !== "set-cookie") outgoing.setHeader(name, value);
        });
        const getSetCookie = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
        if (typeof getSetCookie === "function") {
          const cookies = getSetCookie.call(response.headers);
          if (cookies.length > 0) outgoing.setHeader("set-cookie", cookies);
        } else {
          const cookie = response.headers.get("set-cookie");
          if (cookie !== null) outgoing.setHeader("set-cookie", cookie);
        }
        if (method === "HEAD" || response.status === 204 || response.status === 304) {
          outgoing.end();
          return;
        }
        const responseBody = Buffer.from(await response.arrayBuffer());
        if (!abortController.signal.aborted && !outgoing.destroyed) outgoing.end(responseBody);
      } finally {
        incoming.removeListener("aborted", onIncomingAborted);
        outgoing.removeListener("close", onOutgoingClose);
      }
    } catch {
      if (!outgoing.headersSent) sendJsonError(outgoing, 500, "INTERNAL_SERVER_ERROR");
      else outgoing.destroy();
    }
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 100;
  return server;
}
