import type {
  AdmissionGrantVerifier,
  AdmissionPolicy,
  AdmissionStore,
} from "./admission.js";
import { createAdmissionService, parseAdmissionGrantClaims } from "./admission.js";
import type { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import type { ServiceRequestNonceStore } from "./service-request-auth.js";

const MAX_BODY_BYTES = 16 * 1024;
const SERVER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROCESS_CREDENTIAL_PATTERN = /^pszproc_[A-Za-z0-9_-]{43}$/;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;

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
 * Private Dedicated Server admission endpoint. A process-generation-scoped
 * bearer credential authenticates the caller; a shared nonce store rejects
 * exact request replays. TLS/private networking is mandatory in deployment.
 */
export function createDedicatedServerAdmissionHttpHandler(dependencies: {
  registry: Pick<PostgresDedicatedServerRegistry, "authenticateAdmissionCredential">;
  nonceStore: ServiceRequestNonceStore;
  verifier: AdmissionGrantVerifier;
  store: AdmissionStore;
  policy: AdmissionPolicy;
  now?: () => number;
}) {
  const admission = createAdmissionService({
    verifier: dependencies.verifier,
    store: dependencies.store,
    policy: dependencies.policy,
    now: dependencies.now,
  });
  const now = dependencies.now ?? (() => Math.floor(Date.now() / 1000));

  return async function handleDedicatedServerAdmission(request: Request): Promise<Response> {
    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    if (request.headers.has("origin")) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);
    const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") return json({ error: "UNSUPPORTED_MEDIA_TYPE" }, 415);

    const serverInstanceId = request.headers.get("x-psz-server-instance-id");
    const processCredential = request.headers.get("x-psz-process-credential");
    const timestampText = request.headers.get("x-psz-process-timestamp");
    const nonce = request.headers.get("x-psz-process-nonce");
    if (!serverInstanceId || !SERVER_ID_PATTERN.test(serverInstanceId) ||
        !processCredential || !PROCESS_CREDENTIAL_PATTERN.test(processCredential) ||
        !timestampText || !/^\\d{1,12}$/.test(timestampText) ||
        !nonce || !NONCE_PATTERN.test(nonce)) {
      return json({ error: "PROCESS_AUTH_REQUIRED" }, 401);
    }
    const timestamp = Number(timestampText);
    if (!Number.isSafeInteger(timestamp) || Math.abs(now() - timestamp) > 30) {
      return json({ error: "PROCESS_AUTH_EXPIRED" }, 401);
    }

    const declaredLength = request.headers.get("content-length");
    if (declaredLength !== null &&
        (!/^\\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BODY_BYTES)) {
      return json({ error: "INVALID_REQUEST_BODY" }, 400);
    }
    const body = await readBoundedBody(request);
    if (!body || body.byteLength === 0) return json({ error: "INVALID_REQUEST_BODY" }, 400);

    let processGeneration: number | null;
    try {
      processGeneration = await dependencies.registry.authenticateAdmissionCredential(
        serverInstanceId, processCredential,
      );
    } catch {
      return json({ error: "PROCESS_AUTH_UNAVAILABLE" }, 503);
    }
    if (processGeneration === null) return json({ error: "PROCESS_AUTH_INVALID" }, 401);

    let nonceClaimed: boolean;
    try {
      nonceClaimed = await dependencies.nonceStore.claim(
        "dedicated-server:" + serverInstanceId + ":" + processGeneration,
        nonce,
        timestamp + 31,
      );
    } catch {
      return json({ error: "PROCESS_AUTH_UNAVAILABLE" }, 503);
    }
    if (!nonceClaimed) return json({ error: "PROCESS_REQUEST_REPLAYED" }, 409);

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
    if (claims.server_instance_id !== serverInstanceId) {
      return json({ error: "ADMISSION_WRONG_SERVER" }, 403);
    }
    if (claims.server_process_generation !== processGeneration) {
      return json({ error: "ADMISSION_STALE_PROCESS" }, 409);
    }

    const decision = await admission.admit(record.token, {
      matchId: claims.match_id,
      serverInstanceId,
      serverProcessGeneration: processGeneration,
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
      case "stale_server_process":
        return json({ error: "ADMISSION_STALE_PROCESS" }, 409);
      default:
        return json({ error: "ADMISSION_REJECTED" }, 401);
    }
  };
}
