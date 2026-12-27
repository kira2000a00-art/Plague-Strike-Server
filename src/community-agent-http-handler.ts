import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { AuthenticatedSessionRequest } from "./session-http-handler.js";
import type { CommunityAgentHeartbeat, PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const CODE = /^pszp_[A-Za-z0-9_-]{43}$/;
const TOKEN = /^psza_[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACCOUNT = /^[A-Za-z0-9._:-]{1,256}$/;
const AGENT_VERSION = /^[A-Za-z0-9._+-]{1,64}$/;
const BUILD = /^[A-Za-z0-9._+-]{1,64}$/;
const MAP = /^[A-Za-z0-9._-]{1,96}$/;
const MODE = /^[A-Za-z0-9._-]{1,48}$/;
const RESULT_CODE = /^[a-z0-9_]{1,64}$/;
const PROCESS_STATES = new Set(["stopped", "starting", "running", "stopping", "failed", "unknown"]);
const MAX_BODY_BYTES = 16 * 1024;

const MAX_POLL_WAIT_SECONDS = 25;
const POLL_INTERVAL_MS = 1000;

function waitForPollTick(signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const finish = (elapsed: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(elapsed);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), POLL_INTERVAL_MS);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type AgentIdentity = { communityServerId: string; credentialId: string };
type RateAction = "pairing_create" | "pairing_redeem" | "command_create" | "credential_revoke" | "heartbeat" | "poll" | "ack" | "result";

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
async function readJson(request: Request): Promise<Record<string, unknown> | null> {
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
  if (total === 0) return null;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch { return null; }
}
function exactKeys(value: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every(key => Object.hasOwn(value, key)) &&
    keys.every(key => required.includes(key) || optional.includes(key));
}
function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
function bearer(request: Request): string | null {
  const value = request.headers.get("authorization");
  if (!value || !/^Bearer psza_[A-Za-z0-9_-]{43}$/.test(value)) return null;
  return value.slice(7);
}

export interface CommunityAgentHttpHandlerDependencies {
  store: PostgresCommunityAgentStore;
  authenticate(request: Request): Promise<AuthenticatedSessionRequest | null>;
  verifyCsrf(request: Request, session: AuthenticatedSessionRequest): Promise<boolean>;
  allowedOrigins: readonly string[];
  getTrustedClientKey(request: Request): string;
}

export function createCommunityAgentHttpHandler(dependencies: CommunityAgentHttpHandlerDependencies) {
  const origins = new Set<string>();
  for (const value of dependencies.allowedOrigins) {
    let parsed: URL;
    try { parsed = new URL(value); } catch { throw new TypeError("Invalid Community Agent Origin allowlist."); }
    if (parsed.protocol !== "https:" || parsed.origin !== value || parsed.pathname !== "/" ||
        parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new TypeError("Community Agent Origins must be exact HTTPS origins.");
    }
    origins.add(parsed.origin);
  }
  if (origins.size === 0) throw new TypeError("At least one allowed HTTPS Origin is required.");

  async function rateLimit(action: RateAction, scopeType: "account" | "client" | "credential",
    scopeValue: string, maxRequests: number): Promise<boolean> {
    return dependencies.store.consumeRateLimit({ scopeType, scopeValue, action, maxRequests });
  }
  function clientKey(request: Request): string {
    const value = dependencies.getTrustedClientKey(request);
    if (typeof value !== "string" || value.length < 1 || value.length > 512) {
      throw new TypeError("Trusted client identity unavailable.");
    }
    return value;
  }
  async function authenticateOwner(request: Request): Promise<AuthenticatedSessionRequest | Response> {
    let session: AuthenticatedSessionRequest | null;
    try { session = await dependencies.authenticate(request); }
    catch { return json({ error: "AUTHENTICATION_UNAVAILABLE" }, 503); }
    if (!session || !ACCOUNT.test(session.accountId) ||
        typeof session.sessionBindingSecret !== "string" || session.sessionBindingSecret.length < 32 ||
        (session.transport !== "cookie" && session.transport !== "bearer")) {
      return json({ error: "AUTHENTICATION_REQUIRED" }, 401);
    }
    if (session.transport === "cookie") {
      if (!request.headers.has("origin")) return json({ error: "ORIGIN_REQUIRED" }, 403);
      let valid = false;
      try { valid = await dependencies.verifyCsrf(request, session); }
      catch { return json({ error: "CSRF_VALIDATION_UNAVAILABLE" }, 503); }
      if (!valid) return json({ error: "CSRF_REJECTED" }, 403);
    }
    return session;
  }
  async function authenticateAgent(request: Request): Promise<AgentIdentity | Response> {
    const token = bearer(request);
    if (!token || !TOKEN.test(token)) return json({ error: "AGENT_AUTH_REQUIRED" }, 401);
    let identity: AgentIdentity | null;
    try { identity = await dependencies.store.authenticateAgent(token); }
    catch { return json({ error: "AGENT_AUTH_UNAVAILABLE" }, 503); }
    if (!identity) return json({ error: "AGENT_CREDENTIAL_INVALID" }, 401);
    return identity;
  }

  return async function handleCommunityAgentRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.protocol !== "https:") return json({ error: "HTTPS_REQUIRED" }, 400);
    const path = url.pathname;
    const route =
      path === "/v1/community-agent/pairing-challenges" ? "pairing_create" :
      /^\/v1\/community-agent\/servers\/[0-9a-f-]{36}\/credentials\/revoke$/i.test(path) ? "credential_revoke" :
      /^\/v1\/community-agent\/servers\/[0-9a-f-]{36}\/commands$/i.test(path) ? "owner_command_create" :
      path === "/v1/community-agent/enroll" ? "enroll" :
      path === "/v1/community-agent/heartbeat" ? "heartbeat" :
      path === "/v1/community-agent/commands/poll" ? "poll" :
      /^\/v1\/community-agent\/commands\/[0-9a-f-]{36}\/ack$/i.test(path) ? "ack" :
      /^\/v1\/community-agent\/commands\/[0-9a-f-]{36}\/result$/i.test(path) ? "result" : null;
    if (!route) return json({ error: "NOT_FOUND" }, 404);
    if (request.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    const origin = request.headers.get("origin");
    if (origin !== null && !origins.has(origin)) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);

    try {
      if (route === "credential_revoke") {
        const owner = await authenticateOwner(request);
        if (owner instanceof Response) return owner;
        const serverId = path.match(/^\/v1\/community-agent\/servers\/([0-9a-f-]{36})\/credentials\/revoke$/i)?.[1];
        if (!serverId || !UUID.test(serverId)) return json({ error: "INVALID_SERVER_ID" }, 400);
        const value = await readJson(request);
        if (!value || !exactKeys(value, [])) return json({ error: "INVALID_REQUEST_BODY" }, 400);
        const key = clientKey(request);
        if (!(await rateLimit("credential_revoke", "account", owner.accountId, 3)) ||
            !(await rateLimit("credential_revoke", "client", key, 20))) {
          return json({ error: "RATE_LIMITED" }, 429);
        }
        const status = await dependencies.store.revokeAgentCredential({
          accountId: owner.accountId,
          communityServerId: serverId,
        });
        if (status === "not_found") return json({ error: "COMMUNITY_SERVER_NOT_FOUND" }, 404);
        return json({ status }, 200);
      }

      if (route === "owner_command_create") {
        const owner = await authenticateOwner(request);
        if (owner instanceof Response) return owner;
        const serverId = path.match(/^\/v1\/community-agent\/servers\/([0-9a-f-]{36})\/commands$/i)?.[1];
        if (!serverId || !UUID.test(serverId)) return json({ error: "INVALID_SERVER_ID" }, 400);
        const value = await readJson(request);
        if (!value || !exactKeys(value, ["idempotencyKey", "operation"], ["parameters"]) ||
            typeof value.idempotencyKey !== "string" ||
            !/^[A-Za-z0-9._:-]{1,128}$/.test(value.idempotencyKey) ||
            !["server.start", "server.stop", "server.restart", "server.status.refresh", "server.update"].includes(String(value.operation)) ||
            (value.parameters !== undefined &&
              (typeof value.parameters !== "object" || value.parameters === null ||
               Array.isArray(value.parameters) || Object.keys(value.parameters as object).length !== 0))) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        if (value.operation === "server.update") {
          return json({ error: "OPERATION_NOT_AVAILABLE" }, 409);
        }
        const key = clientKey(request);
        if (!(await rateLimit("command_create", "account", owner.accountId, 30)) ||
            !(await rateLimit("command_create", "client", key, 60))) {
          return json({ error: "RATE_LIMITED" }, 429);
        }
        const result = await dependencies.store.createOwnerCommand({
          accountId: owner.accountId,
          communityServerId: serverId,
          idempotencyKey: value.idempotencyKey,
          operation: value.operation as "server.start" | "server.stop" | "server.restart" | "server.status.refresh",
          parameters: (value.parameters ?? {}) as Record<string, unknown>,
        });
        if (result.status === "conflict") return json({ error: "IDEMPOTENCY_CONFLICT" }, 409);
        return json({ commandId: result.commandId, status: result.status }, result.status === "queued" ? 202 : 200);
      }

      if (route === "pairing_create") {
        const owner = await authenticateOwner(request);
        if (owner instanceof Response) return owner;
        const value = await readJson(request);
        if (!value || !exactKeys(value, ["serverLabel"], ["communityServerId"]) ||
            typeof value.serverLabel !== "string" || value.serverLabel.trim().length < 1 ||
            value.serverLabel.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(value.serverLabel) ||
            (value.communityServerId !== undefined &&
              (typeof value.communityServerId !== "string" || !UUID.test(value.communityServerId)))) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const key = clientKey(request);
        if (!(await rateLimit("pairing_create", "account", owner.accountId, 3)) ||
            !(await rateLimit("pairing_create", "client", key, 20))) {
          return json({ error: "RATE_LIMITED" }, 429);
        }
        const challenge = dependencies.store.createPairingCode();
        const inserted = await dependencies.store.insertPairingChallenge({
          challengeId: challenge.challengeId, codeDigest: challenge.digest,
          accountId: owner.accountId, serverLabel: value.serverLabel.trim(), expiresAt: challenge.expiresAt,
          ...(typeof value.communityServerId === "string"
            ? { targetCommunityServerId: value.communityServerId } : {}),
        });
        if (!inserted) return json({ error: "COMMUNITY_SERVER_NOT_FOUND" }, 404);
        return json({
          challengeId: challenge.challengeId,
          pairingCode: challenge.code,
          expiresAt: challenge.expiresAt,
          purpose: typeof value.communityServerId === "string" ? "credential_rotation" : "initial_enrollment",
        }, 201);
      }

      if (route === "enroll") {
        const value = await readJson(request);
        if (!value || !exactKeys(value, ["protocolVersion", "pairingCode"]) ||
            value.protocolVersion !== "1" || typeof value.pairingCode !== "string" || !CODE.test(value.pairingCode)) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const key = clientKey(request);
        if (!(await rateLimit("pairing_redeem", "client", key, 10))) return json({ error: "RATE_LIMITED" }, 429);
        const token = dependencies.store.createAgentToken();
        const result = await dependencies.store.redeemPairingChallenge({
          codeDigest: digest(value.pairingCode), communityServerId: randomUUID(),
          credentialId: token.credentialId, tokenDigest: token.digest,
        });
        if (!result) return json({ error: "PAIRING_CODE_INVALID_OR_EXPIRED" }, 401);
        return json({
          communityServerId: result.communityServerId, credentialId: result.credentialId,
          agentCredential: token.token, protocolVersion: 1,
        }, 201);
      }

      const identity = await authenticateAgent(request);
      if (identity instanceof Response) return identity;
      const credentialScope = identity.credentialId;

      if (route === "heartbeat") {
        if (!(await rateLimit("heartbeat", "credential", credentialScope, 120))) return json({ error: "RATE_LIMITED" }, 429);
        const value = await readJson(request);
        if (!value || !exactKeys(value,
          ["protocolVersion", "agentVersion", "processGeneration", "sequence", "serverProcessState"],
          ["serverBuild", "currentMap", "currentMode", "playerCount", "telemetry"]) ||
          value.protocolVersion !== 1 ||
          typeof value.agentVersion !== "string" || !AGENT_VERSION.test(value.agentVersion) ||
          typeof value.processGeneration !== "string" || !UUID.test(value.processGeneration) ||
          !Number.isSafeInteger(value.sequence) || (value.sequence as number) < 0 ||
          typeof value.serverProcessState !== "string" || !PROCESS_STATES.has(value.serverProcessState) ||
          (value.serverBuild !== undefined && (typeof value.serverBuild !== "string" || !BUILD.test(value.serverBuild))) ||
          (value.currentMap !== undefined && (typeof value.currentMap !== "string" || !MAP.test(value.currentMap))) ||
          (value.currentMode !== undefined && (typeof value.currentMode !== "string" || !MODE.test(value.currentMode))) ||
          (value.playerCount !== undefined &&
            (!Number.isSafeInteger(value.playerCount) || (value.playerCount as number) < 0 || (value.playerCount as number) > 512)) ||
          (value.telemetry !== undefined &&
            (typeof value.telemetry !== "object" || value.telemetry === null || Array.isArray(value.telemetry)))) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const telemetry = (value.telemetry ?? {}) as Record<string, unknown>;
        if (Object.keys(telemetry).some(keyName => !["cpuPercent", "memoryBytes", "diskFreeBytes"].includes(keyName)) ||
            (telemetry.cpuPercent !== undefined &&
              (!Number.isFinite(telemetry.cpuPercent) || (telemetry.cpuPercent as number) < 0 || (telemetry.cpuPercent as number) > 100)) ||
            (telemetry.memoryBytes !== undefined &&
              (!Number.isSafeInteger(telemetry.memoryBytes) || (telemetry.memoryBytes as number) < 0)) ||
            (telemetry.diskFreeBytes !== undefined &&
              (!Number.isSafeInteger(telemetry.diskFreeBytes) || (telemetry.diskFreeBytes as number) < 0))) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const heartbeat: CommunityAgentHeartbeat = {
          protocolVersion: 1,
          agentVersion: value.agentVersion as string,
          processGeneration: value.processGeneration as string,
          sequence: value.sequence as number,
          processState: value.serverProcessState as CommunityAgentHeartbeat["processState"],
          ...(typeof value.serverBuild === "string" ? { build: value.serverBuild } : {}),
          ...(typeof value.currentMap === "string" ? { map: value.currentMap } : {}),
          ...(typeof value.currentMode === "string" ? { mode: value.currentMode } : {}),
          ...(typeof value.playerCount === "number" ? { playerCount: value.playerCount } : {}),
          ...(typeof telemetry.cpuPercent === "number" ? { cpuPercent: telemetry.cpuPercent } : {}),
          ...(typeof telemetry.memoryBytes === "number" ? { memoryBytes: telemetry.memoryBytes } : {}),
          ...(typeof telemetry.diskFreeBytes === "number" ? { diskFreeBytes: telemetry.diskFreeBytes } : {}),
        };
        const result = await dependencies.store.heartbeat(identity, heartbeat);
        if (result.status === "not_found") return json({ error: "AGENT_NOT_FOUND" }, 401);
        if (result.status === "stale_generation") return json({ error: "STALE_PROCESS_GENERATION" }, 409);
        if (result.status === "stale_sequence") return json({ error: "STALE_HEARTBEAT_SEQUENCE" }, 409);
        return json({
          accepted: true,
          serverTime: result.serverTime,
          nextHeartbeatSeconds: 15,
          commandPollAfterSeconds: 0,
        }, 200);
      }

      if (route === "poll") {
        if (!(await rateLimit("poll", "credential", credentialScope, 120))) return json({ error: "RATE_LIMITED" }, 429);
        const value = await readJson(request);
        if (!value || !exactKeys(value, ["protocolVersion", "processGeneration"],
          ["lastAcknowledgedSequence", "waitSeconds"]) ||
            value.protocolVersion !== 1 ||
            typeof value.processGeneration !== "string" || !UUID.test(value.processGeneration) ||
            (value.lastAcknowledgedSequence !== undefined &&
              (!Number.isSafeInteger(value.lastAcknowledgedSequence) || (value.lastAcknowledgedSequence as number) < 0)) ||
            (value.waitSeconds !== undefined &&
              (!Number.isSafeInteger(value.waitSeconds) || (value.waitSeconds as number) < 0 ||
               (value.waitSeconds as number) > MAX_POLL_WAIT_SECONDS))) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const waitSeconds = (value.waitSeconds as number | undefined) ?? 0;
        const deadline = performance.now() + waitSeconds * 1000;
        while (true) {
          if (request.signal.aborted) return json({ commands: [] }, 200);
          const command = await dependencies.store.pollCommand(identity, value.processGeneration);
          if (command === "stale_generation") return json({ error: "STALE_PROCESS_GENERATION" }, 409);
          if (command) return json({ commands: [command] }, 200);
          if (waitSeconds === 0 || performance.now() >= deadline || request.signal.aborted) {
            return json({ commands: [] }, 200);
          }
          if (!(await waitForPollTick(request.signal))) return json({ commands: [] }, 200);
        }
      }

      const commandId = path.match(/\/commands\/([0-9a-f-]{36})\/(ack|result)$/i)?.[1];
      if (!commandId || !UUID.test(commandId)) return json({ error: "INVALID_COMMAND_ID" }, 400);
      if (route === "ack") {
        if (!(await rateLimit("ack", "credential", credentialScope, 120))) return json({ error: "RATE_LIMITED" }, 429);
        const value = await readJson(request);
        if (!value || !exactKeys(value, ["processGeneration", "state"], ["reasonCode"]) ||
            typeof value.processGeneration !== "string" || !UUID.test(value.processGeneration) ||
            (value.state !== "accepted" && value.state !== "rejected") ||
            (value.reasonCode !== undefined && (typeof value.reasonCode !== "string" || !RESULT_CODE.test(value.reasonCode)))) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const status = await dependencies.store.acknowledgeCommand({
          identity, processGeneration: value.processGeneration, commandId,
          accepted: value.state === "accepted",
          ...(typeof value.reasonCode === "string" ? { reasonCode: value.reasonCode } : {}),
        });
        if (status === "not_found") return json({ error: "COMMAND_NOT_FOUND" }, 404);
        if (status === "conflict") return json({ error: "COMMAND_STATE_CONFLICT" }, 409);
        return json({ status: status === "duplicate" ? "duplicate" : "accepted" }, 200);
      }

      if (!(await rateLimit("result", "credential", credentialScope, 120))) return json({ error: "RATE_LIMITED" }, 429);
      const value = await readJson(request);
      if (!value || !exactKeys(value, ["processGeneration", "state"], ["resultCode", "safeMessage"]) ||
          typeof value.processGeneration !== "string" || !UUID.test(value.processGeneration) ||
          !["running", "succeeded", "failed"].includes(String(value.state)) ||
          (value.resultCode !== undefined && (typeof value.resultCode !== "string" || !RESULT_CODE.test(value.resultCode))) ||
          (value.safeMessage !== undefined && (typeof value.safeMessage !== "string" || value.safeMessage.length > 1000 || /[\u0000-\u001f\u007f]/.test(value.safeMessage))) ||
          (value.startedAt !== undefined && (typeof value.startedAt !== "string" || !Number.isFinite(Date.parse(value.startedAt)))) ||
          (value.completedAt !== undefined && (typeof value.completedAt !== "string" || !Number.isFinite(Date.parse(value.completedAt))))) {
        return json({ error: "INVALID_REQUEST_BODY" }, 400);
      }
      const status = await dependencies.store.reportCommandResult({
        identity, processGeneration: value.processGeneration, commandId,
        state: value.state as "running" | "succeeded" | "failed",
        ...(typeof value.resultCode === "string" ? { resultCode: value.resultCode } : {}),
        ...(typeof value.safeMessage === "string" ? { safeMessage: value.safeMessage } : {}),
      });
      if (status === "not_found") return json({ error: "COMMAND_NOT_FOUND" }, 404);
      if (status === "conflict") return json({ error: "COMMAND_STATE_CONFLICT" }, 409);
      return json({ status: status === "duplicate" ? "duplicate" : "accepted" }, 200);
    } catch (error) {
      if (error instanceof Error && error.message === "COMMUNITY_SERVER_NOT_FOUND") return json({ error: "COMMUNITY_SERVER_NOT_FOUND" }, 404);
      if (error instanceof TypeError) return json({ error: "INVALID_REQUEST_BODY" }, 400);
      return json({ error: "COMMUNITY_AGENT_UNAVAILABLE" }, 503);
    }
  };
}
