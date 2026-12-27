import type { PostgresProviderOperationStore } from "./postgres-provider-operation-store.js";
import type { PostgresProviderWorkerRegistry } from "./postgres-provider-worker-registry.js";
import type {
  DedicatedServerRegion,
  PostgresDedicatedServerRegistry,
  ProvisionDedicatedServerCommand,
  RotateAdmissionCredentialCommand,
} from "./dedicated-server-registry.js";
import type { createServiceRequestAuthenticator } from "./service-request-auth.js";
import type { PostgresServerCredentialRotationRequestStore } from "./postgres-server-credential-rotation-request-store.js";

const MAX_BODY_BYTES = 16 * 1024;
const REGIONS = new Set<DedicatedServerRegion>([
  "europe", "north_america", "south_america", "asia", "oceania", "middle_east", "africa",
]);
const SERVER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

function parseJson(body: Uint8Array): unknown | null {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
  catch { return null; }
}

function parseRegistration(value: unknown): ProvisionDedicatedServerCommand | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "admissionCredential,buildId,gamePort,heartbeatToken,maxPlayers,providerServerId,region,registrationRequestId" ||
      typeof record.registrationRequestId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.registrationRequestId) ||
      typeof record.heartbeatToken !== "string" || !/^pszsrv_[A-Za-z0-9_-]{43}$/.test(record.heartbeatToken) ||
      typeof record.admissionCredential !== "string" || !/^pszproc_[A-Za-z0-9_-]{43}$/.test(record.admissionCredential) ||
      typeof record.providerServerId !== "string" ||
      !/^[A-Za-z0-9._:-]{1,256}$/.test(record.providerServerId) ||
      typeof record.region !== "string" || !REGIONS.has(record.region as DedicatedServerRegion) ||
      typeof record.buildId !== "string" || !/^[A-Za-z0-9._+-]{1,128}$/.test(record.buildId) ||
      !Number.isSafeInteger(record.gamePort) || (record.gamePort as number) < 1 || (record.gamePort as number) > 65535 ||
      !Number.isSafeInteger(record.maxPlayers) || (record.maxPlayers as number) < 1 || (record.maxPlayers as number) > 256) {
    return null;
  }
  return record as unknown as ProvisionDedicatedServerCommand;
}

interface CreateCredentialRotationRequestCommand {
  operationId: string;
  expectedProcessGeneration: number;
}

function parseCredentialRotationRequest(value: unknown): CreateCredentialRotationRequestCommand | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "expectedProcessGeneration,operationId" ||
      typeof record.operationId !== "string" || !SERVER_ID.test(record.operationId) ||
      !Number.isSafeInteger(record.expectedProcessGeneration) ||
      (record.expectedProcessGeneration as number) < 0 ||
      (record.expectedProcessGeneration as number) >= Number.MAX_SAFE_INTEGER) {
    return null;
  }
  return record as unknown as CreateCredentialRotationRequestCommand;
}

function parseCredentialRotation(value: unknown): RotateAdmissionCredentialCommand | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "admissionCredential,expectedProcessGeneration" ||
      typeof record.admissionCredential !== "string" ||
      !/^pszproc_[A-Za-z0-9_-]{43}$/.test(record.admissionCredential) ||
      !Number.isSafeInteger(record.expectedProcessGeneration) ||
      (record.expectedProcessGeneration as number) < 0) {
    return null;
  }
  return record as unknown as RotateAdmissionCredentialCommand;
}

function serviceAuthError(status: string): Response {
  switch (status) {
    case "invalid": return json({ error: "SERVICE_AUTH_INVALID" }, 401);
    case "expired": return json({ error: "SERVICE_AUTH_EXPIRED" }, 401);
    case "forbidden": return json({ error: "SERVICE_PERMISSION_DENIED" }, 403);
    case "replayed": return json({ error: "SERVICE_REQUEST_REPLAYED" }, 409);
    default: return json({ error: "SERVICE_AUTH_UNAVAILABLE" }, 503);
  }
}

/**
 * Private orchestrator control plane. This registers instances after a hosting
 * provider has created them; it does not call a cloud provider or create VMs.
 */
export function createDedicatedServerControlHttpHandler(dependencies: {
  authenticator: ReturnType<typeof createServiceRequestAuthenticator>;
  registry: Pick<PostgresDedicatedServerRegistry, "provision" | "markStale" | "markDraining" | "markTerminated" | "rotateAdmissionCredential">;
  operations: Pick<PostgresProviderOperationStore, "retryDeadLetter" | "getSummary">;
  workers?: Pick<PostgresProviderWorkerRegistry, "getSummary">;
  rotationRequests?: Pick<PostgresServerCredentialRotationRequestStore, "enqueue">;
  staleAfterSeconds: number;
  provisioningTimeoutSeconds: number;
}) {
  if (!Number.isSafeInteger(dependencies.staleAfterSeconds) ||
      dependencies.staleAfterSeconds < 5 || dependencies.staleAfterSeconds > 3600 ||
      !Number.isSafeInteger(dependencies.provisioningTimeoutSeconds) ||
      dependencies.provisioningTimeoutSeconds < 30 || dependencies.provisioningTimeoutSeconds > 3600) {
    throw new TypeError("Invalid server heartbeat timeout.");
  }

  return async function handleDedicatedServerControl(request: Request): Promise<Response> {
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
    const path = url.pathname + url.search;
    const route = url.pathname;
    let permission: string;
    let action: "register" | "sweep" | "drain" | "terminate" | "rotate_credential" | "rotation_request" | "retry_operation" | "operation_summary" | "worker_summary";
    let serverInstanceId: string | undefined;
    let operationId: string | undefined;
    if (route === "/internal/servers/register") {
      permission = "server:register";
      action = "register";
    } else if (route === "/internal/servers/sweep-stale") {
      permission = "server:maintenance";
      action = "sweep";
    } else if (route === "/internal/provider-operations/summary") {
      permission = "server:maintenance";
      action = "operation_summary";
    } else if (route === "/internal/provider-workers/summary" && dependencies.workers) {
      permission = "server:maintenance";
      action = "worker_summary";
    } else {
      const retryMatch = /^\/internal\/provider-operations\/([0-9a-f-]{36})\/retry$/.exec(route);
      if (retryMatch && SERVER_ID.test(retryMatch[1]!)) {
        operationId = retryMatch[1]!;
        permission = "server:maintenance";
        action = "retry_operation";
      } else {
        const serverMatch = /^\/internal\/servers\/([0-9a-f-]{36})\/(drain|terminate|rotate-admission-credential|credential-rotation-requests)$/.exec(route);
        if (!serverMatch || !SERVER_ID.test(serverMatch[1]!)) return json({ error: "NOT_FOUND" }, 404);
        serverInstanceId = serverMatch[1]!;
        action = serverMatch[2] === "rotate-admission-credential"
          ? "rotate_credential"
          : serverMatch[2] === "credential-rotation-requests"
            ? "rotation_request"
            : serverMatch[2] as "drain" | "terminate";
        permission = action === "drain" ? "server:drain"
          : action === "terminate" ? "server:terminate" : "server:credential:rotate";
      }
    }

    const auth = await dependencies.authenticator.authenticate({
      method: request.method,
      path,
      body,
      headers: { keyId, timestamp, nonce, signature },
    }, permission);
    if (auth.status !== "authenticated") return serviceAuthError(auth.status);

    const parsed = parseJson(body);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return json({ error: "INVALID_REQUEST_BODY" }, 400);
    }

    try {
      if (action === "register") {
        const command = parseRegistration(parsed);
        if (!command) return json({ error: "INVALID_REQUEST_BODY" }, 400);
        const provisioned = await dependencies.registry.provision(command);
        if (provisioned === "registration_conflict") return json({ error: "REGISTRATION_CONFLICT" }, 409);
        const { registration, ...response } = provisioned;
        return json(response, registration === "created" ? 201 : 200);
      }
      if (action === "rotation_request") {
        const command = parseCredentialRotationRequest(parsed);
        if (!command) return json({ error: "INVALID_REQUEST_BODY" }, 400);
        if (!dependencies.rotationRequests) return json({ error: "SERVER_CONTROL_UNAVAILABLE" }, 503);
        const result = await dependencies.rotationRequests.enqueue({
          serverInstanceId: serverInstanceId!,
          operationId: command.operationId,
          expectedProcessGeneration: command.expectedProcessGeneration,
        });
        if (result.status === "not_found") return json({ error: "SERVER_NOT_FOUND" }, 404);
        if (result.status === "generation_conflict") {
          return json({ error: "SERVER_PROCESS_GENERATION_CONFLICT" }, 409);
        }
        if (result.status === "idempotency_conflict") {
          return json({ error: "IDEMPOTENCY_KEY_CONFLICT" }, 409);
        }
        if (result.status === "already_pending") return json({ error: "ROTATION_ALREADY_PENDING" }, 409);
        const state = result.request;
        return json({
          status: result.status === "queued" ? "queued" : state.requestStatus,
          operationId: state.operationId,
          serverInstanceId: state.serverInstanceId,
          ...(state.operationStatus ? { operationStatus: state.operationStatus } : {}),
          ...(state.phase ? { phase: state.phase } : {}),
        }, result.status === "queued" || (state.requestStatus !== "rejected" && state.requestStatus !== "cancelled") ? 202 : 409);
      }
      if (action === "rotate_credential") {
        const command = parseCredentialRotation(parsed);
        if (!command) return json({ error: "INVALID_REQUEST_BODY" }, 400);
        const result = await dependencies.registry.rotateAdmissionCredential(serverInstanceId!, command);
        if (result === "not_found") return json({ error: "SERVER_NOT_FOUND" }, 404);
        if (result === "terminated") return json({ error: "SERVER_TERMINATED" }, 409);
        if (result === "busy") return json({ error: "SERVER_PROCESS_MUST_BE_INACTIVE" }, 409);
        if (result === "generation_conflict") return json({ error: "SERVER_PROCESS_GENERATION_CONFLICT" }, 409);
        return json({
          status: "credential_rotated",
          serverInstanceId: result.serverInstanceId,
          processGeneration: result.processGeneration,
          admissionCredential: result.admissionCredential,
        }, 200);
      }
      if (Object.keys(parsed).length !== 0) return json({ error: "INVALID_REQUEST_BODY" }, 400);
      if (action === "operation_summary") {
        return json({ status: "ok", ...(await dependencies.operations.getSummary()) }, 200);
      }
      if (action === "worker_summary") {
        return json({ status: "ok", ...(await dependencies.workers!.getSummary()) }, 200);
      }
      if (action === "retry_operation") {
        const retried = await dependencies.operations.retryDeadLetter(operationId!);
        if (retried === "not_found") return json({ error: "PROVIDER_OPERATION_NOT_FOUND" }, 404);
        if (retried === "not_dead_letter") return json({ error: "PROVIDER_OPERATION_NOT_DEAD_LETTER" }, 409);
        return json({ status: "requeued", operationId }, 202);
      }
      if (action === "sweep") {
        const markedOffline = await dependencies.registry.markStale({
          staleAfterSeconds: dependencies.staleAfterSeconds,
          provisioningTimeoutSeconds: dependencies.provisioningTimeoutSeconds,
          limit: 1000,
        });
        return json({ status: "completed", markedOffline }, 200);
      }
      if (action === "drain") {
        const result = await dependencies.registry.markDraining(serverInstanceId!);
        if (result === "not_found") return json({ error: "SERVER_NOT_FOUND" }, 404);
        if (result === "invalid_state") return json({ error: "SERVER_STATE_CONFLICT" }, 409);
        return json({ status: result, serverInstanceId }, 200);
      }
      const result = await dependencies.registry.markTerminated(serverInstanceId!);
      if (result === "not_found") return json({ error: "SERVER_NOT_FOUND" }, 404);
      if (result === "not_drained") return json({ error: "SERVER_NOT_DRAINED" }, 409);
      if (result === "still_in_use") return json({ error: "SERVER_STILL_IN_USE" }, 409);
      if (result.status === "termination_queued") {
        return json({ status: result.status, operationId: result.operationId, serverInstanceId }, 202);
      }
      if (result.status === "termination_failed") {
        return json({ error: "PROVIDER_TERMINATION_REQUIRES_OPERATOR", operationId: result.operationId }, 503);
      }
      return json({ status: result.status, operationId: result.operationId, serverInstanceId }, 200);
    } catch {
      return json({ error: "SERVER_CONTROL_UNAVAILABLE" }, 503);
    }
  };
}
