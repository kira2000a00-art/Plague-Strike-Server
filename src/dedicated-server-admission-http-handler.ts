import type {
  AdmissionGrantVerifier,
  AdmissionPolicy,
  AdmissionStore,
} from "./admission.js";
import { createAdmissionService, parseAdmissionGrantClaims } from "./admission.js";
import type { createServiceRequestAuthenticator } from "./service-request-auth.js";

const MAX_BODY_BYTES = 16 * 1024;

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
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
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
 * Private Dedicated Server admission endpoint. The HMAC-authenticated service
 * principal is the server instance identity; the signed grant is a short-lived
 * bearer capability and is consumed atomically in the shared admission store.
 */
export function createDedicatedServerAdmissionHttpHandler(dependencies: {
  authenticator: ReturnType<typeof createServiceRequestAuthenticator>;
  verifier: AdmissionGrantVerifier;
  store: AdmissionStore;
  policy: AdmissionPolicy;
}) {
  const admission = createAdmissionService({
    verifier: dependencies.verifier,
    store: dependencies.store,
    policy: dependencies.policy,
  });

  return async function handleDedicatedServerAdmission(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    if (request.headers.has("origin")) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") return json({ error: "UNSUPPORTED_MEDIA_TYPE" }, 415);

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
    }, "admission:redeem");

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
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return json({ error: "INVALID_REQUEST_BODY" }, 400);
    }
    const record = parsed as Record<string, unknown>;
    if (Object.keys(record).length !== 1 || typeof record.token !== "string" ||
        record.token.length === 0 || record.token.length > 8192) {
      return json({ error: "INVALID_REQUEST_BODY" }, 400);
    }

    let verified;
    try {
      verified = await dependencies.verifier.verify(record.token);
    } catch {
      return json({ error: "ADMISSION_VERIFIER_UNAVAILABLE" }, 503);
    }
    if (verified.status === "unavailable") return json({ error: "ADMISSION_VERIFIER_UNAVAILABLE" }, 503);
    if (verified.status !== "verified") return json({ error: "ADMISSION_REJECTED" }, 401);
    const claims = parseAdmissionGrantClaims(verified.payload);
    if (!claims) return json({ error: "ADMISSION_REJECTED" }, 401);
    if (claims.server_instance_id !== auth.principal.id) {
      return json({ error: "ADMISSION_WRONG_SERVER" }, 403);
    }

    const decision = await admission.admit(record.token, {
      matchId: claims.match_id,
      serverInstanceId: auth.principal.id,
      identity: {
        accountId: claims.sub,
        provider: claims.identity_provider,
        providerSubject: claims.identity_subject,
      },
    });
    if (decision.admitted) {
      return json({
        admitted: true,
        accountId: decision.accountId,
        reservationId: decision.reservationId,
      }, 200);
    }

    switch (decision.reason) {
      case "verifier_unavailable":
      case "admission_store_unavailable":
        return json({ error: "ADMISSION_UNAVAILABLE" }, 503);
      case "wrong_server":
        return json({ error: "ADMISSION_WRONG_SERVER" }, 403);
      case "reservation_already_used":
        return json({ error: "ADMISSION_ALREADY_USED" }, 409);
      default:
        return json({ error: "ADMISSION_REJECTED" }, 401);
    }
  };
}
