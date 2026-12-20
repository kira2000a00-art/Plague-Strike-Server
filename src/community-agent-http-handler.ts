import { createHash, randomUUID } from "node:crypto";
import type { AuthenticatedSessionRequest } from "./session-http-handler.js";
import type { CommunityAgentHeartbeat, PostgresCommunityAgentStore } from "./postgres-community-agent-store.js";

const CODE = /^pszp_[A-Za-z0-9_-]{43}$/;
const TOKEN = /^psza_[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACCOUNT = /^[A-Za-z0-9._:-]{1,256}$/;
const MAX_BODY_BYTES = 16 * 1024;

type AgentIdentity = { communityServerId: string; credentialId: string };
type RateAction = "agent_auth" | "pairing_create" | "pairing_redeem" | "heartbeat" | "poll" | "ack" | "result" | "owner_command" | "owner_credential" | "owner_list" | "owner_command_status";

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
      if (request.method === "GET") {
        if (request.headers.get("sec-fetch-site") === "cross-site") {
          return json({ error: "CROSS_SITE_REQUEST_REJECTED" }, 403);
        }
      } else {
        if (request.headers.get("sec-fetch-site") === "cross-site") {
          return json({ error: "CROSS_SITE_REQUEST_REJECTED" }, 403);
        }
        if (!request.headers.has("origin")) return json({ error: "ORIGIN_REQUIRED" }, 403);
        let valid = false;
        try { valid = await dependencies.verifyCsrf(request, session); }
        catch { return json({ error: "CSRF_VALIDATION_UNAVAILABLE" }, 503); }
        if (!valid) return json({ error: "CSRF_REJECTED" }, 403);
      }
    }
    return session;
  }
  async function authenticateAgent(request: Request): Promise<AgentIdentity | Response> {
    const token = bearer(request);
    if (!token || !TOKEN.test(token)) return json({ error: "AGENT_AUTH_REQUIRED" }, 401);
    let key: string;
    try { key = clientKey(request); }
    catch { return json({ error: "AGENT_AUTH_UNAVAILABLE" }, 503); }
    try {
      if (!(await rateLimit("agent_auth", "client", key, 600))) {
        return json({ error: "RATE_LIMITED" }, 429);
      }
    } catch {
      return json({ error: "AGENT_AUTH_UNAVAILABLE" }, 503);
    }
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
    const ownerCommandMatch = path.match(/^\/v1\/community-servers\/([0-9a-f-]{36})\/commands$/i);
    const ownerCommandStatusMatch = path.match(/^\/v1\/community-servers\/([0-9a-f-]{36})\/commands\/([0-9a-f-]{36})$/i);
    const ownerCredentialMatch = path.match(/^\/v1\/community-servers\/([0-9a-f-]{36})\/agent-credential\/(revoke|rotate)$/);
    const route =
      path === "/v1/community-servers/owned" ? "owner_list" :
      path === "/v1/community-agent/pairing-challenges" ? "pairing_create" :
      path === "/v1/community-agent/enroll" ? "enroll" :
      path === "/v1/community-agent/heartbeat" ? "heartbeat" :
      path === "/v1/community-agent/commands/poll" ? "poll" :
      /^\/v1\/community-agent\/commands\/[0-9a-f-]{36}\/ack$/i.test(path) ? "ack" :
      /^\/v1\/community-agent\/commands\/[0-9a-f-]{36}\/result$/i.test(path) ? "result" :
      ownerCommandMatch ? "owner_command" :
      ownerCommandStatusMatch ? "owner_command_status" :
      ownerCredentialMatch ? (ownerCredentialMatch[2] === "rotate" ? "owner_credential_rotate" : "owner_credential_revoke") : null;
    if (!route) return json({ error: "NOT_FOUND" }, 404);
    if (route === "owner_list" || route === "owner_command_status") {
      if (request.method !== "GET") {
        const response = json({ error: "METHOD_NOT_ALLOWED" }, 405);
        response.headers.set("allow", "GET");
        return response;
      }
    } else if (request.method !== "POST") {
      const response = json({ error: "METHOD_NOT_ALLOWED" }, 405);
      response.headers.set("allow", "POST");
      return response;
    }
    const origin = request.headers.get("origin");
    if (origin !== null && !origins.has(origin)) return json({ error: "ORIGIN_NOT_ALLOWED" }, 403);

    try {
      if (route === "owner_command_status") {
        const owner = await authenticateOwner(request);
        if (owner instanceof Response) return owner;
        const communityServerId = ownerCommandStatusMatch?.[1];
        const commandId = ownerCommandStatusMatch?.[2];
        if (!communityServerId || !UUID.test(communityServerId) || !commandId || !UUID.test(commandId)) {
          return json({ error: "INVALID_COMMAND_ID" }, 400);
        }
        if (new URL(request.url).search !== "") return json({ error: "INVALID_QUERY" }, 400);
        if (!(await rateLimit("owner_command_status", "account", owner.accountId, 120))) {
          return json({ error: "RATE_LIMITED" }, 429);
        }
        const command = await dependencies.store.getOwnerCommand({
          accountId: owner.accountId,
          communityServerId,
          commandId,
        });
        if (!command) return json({ error: "COMMAND_NOT_FOUND" }, 404);
        return json({ command }, 200);
      }

      if (route === "owner_list") {
        const owner = await authenticateOwner(request);
        if (owner instanceof Response) return owner;
        if (new URL(request.url).search !== "") return json({ error: "INVALID_QUERY" }, 400);
        if (!(await rateLimit("owner_list", "account", owner.accountId, 60))) {
          return json({ error: "RATE_LIMITED" }, 429);
        }
        const servers = await dependencies.store.listOwnerServers(owner.accountId);
        return json({ servers }, 200);
      }

      if (route === "owner_credential_revoke" || route === "owner_credential_rotate") {
        const owner = await authenticateOwner(request);
        if (owner instanceof Response) return owner;
        const communityServerId = ownerCredentialMatch?.[1];
        if (!communityServerId || !UUID.test(communityServerId)) {
          return json({ error: "INVALID_COMMUNITY_SERVER_ID" }, 400);
        }
        if (!(await rateLimit("owner_credential", "account", owner.accountId, 5))) {
          return json({ error: "RATE_LIMITED" }, 429);
        }
        const value = await readJson(request);
        if (!value || !exactKeys(value, ["confirm"]) || value.confirm !== true) {
          return json({ error: "CONFIRMATION_REQUIRED" }, 400);
        }
        if (route === "owner_credential_revoke") {
          const revoked = await dependencies.store.revokeOwnerAgentCredential({
            accountId: owner.accountId,
            communityServerId,
          });
          return json({ revoked }, 200);
        }
        const replacement = dependencies.store.createAgentToken();
        await dependencies.store.rotateOwnerAgentCredential({
          accountId: owner.accountId,
          communityServerId,
          credentialId: replacement.credentialId,
          tokenDigest: replacement.digest,
        });
        return json({
          communityServerId,
          credentialId: replacement.credentialId,
          agentCredential: replacement.token,
          protocolVersion: 1,
        }, 200);
      }

      if (route === "owner_command") {
        const owner = await authenticateOwner(request);
        if (owner instanceof Response) return owner;
        const communityServerId = ownerCommandMatch?.[1];
        if (!communityServerId || !UUID.test(communityServerId)) {
          return json({ error: "INVALID_COMMUNITY_SERVER_ID" }, 400);
        }
        if (!(await rateLimit("owner_command", "account", owner.accountId, 30))) {
          return json({ error: "RATE_LIMITED" }, 429);
        }
        const idempotencyKey = request.headers.get("idempotency-key");
        if (!idempotencyKey || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) {
          return json({ error: "IDEMPOTENCY_KEY_REQUIRED" }, 400);
        }
        const value = await readJson(request);
        if (!value || !exactKeys(value, ["operation"], ["parameters"]) ||
            typeof value.operation !== "string" ||
            !["server.start", "server.stop", "server.restart", "server.status.refresh"].includes(value.operation)) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const parameters = value.parameters ?? {};
        if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const parameterRecord = parameters as Record<string, unknown>;
        if (!exactKeys(parameterRecord, [])) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const result = await dependencies.store.createOwnerCommand({
          accountId: owner.accountId,
          communityServerId,
          idempotencyKey,
          operation: value.operation as "server.start" | "server.stop" | "server.restart" | "server.status.refresh",
          parameters: parameterRecord,
        });
        if (result.status === "conflict") return json({ error: "IDEMPOTENCY_CONFLICT" }, 409);
        return json({ commandId: result.commandId, status: result.status },
          result.status === "queued" ? 202 : 200);
      }

      if (route === "pairing_create") {
        const owner = await authenticateOwner(request);
        if (owner instanceof Response) return owner;
        const value = await readJson(request);
        if (!value || !exactKeys(value, ["serverLabel"]) ||
            typeof value.serverLabel !== "string" || value.serverLabel.trim().length < 1 ||
            value.serverLabel.trim().length > 80 || /[\u0000-\u001f\u007f]/.test(value.serverLabel)) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const key = clientKey(request);
        if (!(await rateLimit("pairing_create", "account", owner.accountId, 3)) ||
            !(await rateLimit("pairing_create", "client", key, 20))) {
          return json({ error: "RATE_LIMITED" }, 429);
        }
        const challenge = dependencies.store.createPairingCode();
        await dependencies.store.insertPairingChallenge({
          challengeId: challenge.challengeId, codeDigest: challenge.digest,
          accountId: owner.accountId, serverLabel: value.serverLabel.trim(), expiresAt: challenge.expiresAt,
        });
        return json({ challengeId: challenge.challengeId, pairingCode: challenge.code, expiresAt: challenge.expiresAt }, 201);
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
          ["serverBuild", "currentMap", "currentMode", "playerCount", "telemetry", "publicListing"]) ||
          value.protocolVersion !== 1 ||
          (value.serverBuild !== undefined && typeof value.serverBuild !== "string") ||
          (value.currentMap !== undefined && typeof value.currentMap !== "string") ||
          (value.currentMode !== undefined && typeof value.currentMode !== "string") ||
          (value.playerCount !== undefined && typeof value.playerCount !== "number") ||
          (value.telemetry !== undefined &&
            (typeof value.telemetry !== "object" || value.telemetry === null || Array.isArray(value.telemetry)))) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const telemetry = (value.telemetry ?? {}) as Record<string, unknown>;
        if (Object.keys(telemetry).some(keyName => !["cpuPercent", "memoryBytes", "diskFreeBytes"].includes(keyName)) ||
            (telemetry.cpuPercent !== undefined && typeof telemetry.cpuPercent !== "number") ||
            (telemetry.memoryBytes !== undefined && typeof telemetry.memoryBytes !== "number") ||
            (telemetry.diskFreeBytes !== undefined && typeof telemetry.diskFreeBytes !== "number")) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        let publicListing: CommunityAgentHeartbeat["publicListing"];
        if (value.publicListing !== undefined) {
          if (typeof value.publicListing !== "object" || value.publicListing === null || Array.isArray(value.publicListing)) {
            return json({ error: "INVALID_REQUEST_BODY" }, 400);
          }
          const listing = value.publicListing as Record<string, unknown>;
          if (!exactKeys(listing,
            ["enabled", "address", "gamePort", "queryPort", "maxPlayers", "region", "passwordProtected", "tags"]) ||
            typeof listing.enabled !== "boolean" || typeof listing.address !== "string" ||
            typeof listing.gamePort !== "number" ||
            !(listing.queryPort === null || typeof listing.queryPort === "number") ||
            typeof listing.maxPlayers !== "number" || typeof listing.region !== "string" ||
            typeof listing.passwordProtected !== "boolean" || !Array.isArray(listing.tags)) {
            return json({ error: "INVALID_REQUEST_BODY" }, 400);
          }
          publicListing = {
            enabled: listing.enabled,
            address: listing.address,
            gamePort: listing.gamePort,
            queryPort: listing.queryPort as number | null,
            maxPlayers: listing.maxPlayers,
            region: listing.region as NonNullable<CommunityAgentHeartbeat["publicListing"]>["region"],
            passwordProtected: listing.passwordProtected,
            tags: listing.tags as string[],
          };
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
          ...(publicListing ? { publicListing } : {}),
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
        if (!value || !exactKeys(value, ["protocolVersion", "processGeneration"], ["lastAcknowledgedSequence"]) ||
            value.protocolVersion !== 1 ||
            typeof value.processGeneration !== "string" || !UUID.test(value.processGeneration) ||
            (value.lastAcknowledgedSequence !== undefined &&
              (!Number.isSafeInteger(value.lastAcknowledgedSequence) || (value.lastAcknowledgedSequence as number) < 0))) {
          return json({ error: "INVALID_REQUEST_BODY" }, 400);
        }
        const command = await dependencies.store.pollCommand(identity, value.processGeneration);
        if (command === "stale_generation") return json({ error: "STALE_PROCESS_GENERATION" }, 409);
        return json({ commands: command ? [command] : [] }, 200);
      }

      const commandId = path.match(/\/commands\/([0-9a-f-]{36})\/(ack|result)$/i)?.[1];
      if (!commandId || !UUID.test(commandId)) return json({ error: "INVALID_COMMAND_ID" }, 400);
      if (route === "ack") {
        if (!(await rateLimit("ack", "credential", credentialScope, 120))) return json({ error: "RATE_LIMITED" }, 429);
        const value = await readJson(request);
        if (!value || !exactKeys(value, ["processGeneration", "state"], ["reasonCode"]) ||
            typeof value.processGeneration !== "string" || !UUID.test(value.processGeneration) ||
            (value.state !== "accepted" && value.state !== "rejected") ||
            (value.reasonCode !== undefined && typeof value.reasonCode !== "string")) {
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
      if (!value || !exactKeys(value, ["processGeneration", "state"], ["resultCode", "safeMessage", "startedAt", "completedAt"]) ||
          typeof value.processGeneration !== "string" || !UUID.test(value.processGeneration) ||
          !["running", "succeeded", "failed"].includes(String(value.state)) ||
          (value.resultCode !== undefined && typeof value.resultCode !== "string") ||
          (value.safeMessage !== undefined && typeof value.safeMessage !== "string") ||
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
      if (error instanceof TypeError) return json({ error: "INVALID_REQUEST_BODY" }, 400);
      if (error instanceof Error && error.message === "COMMUNITY_SERVER_NOT_FOUND") {
        return json({ error: "COMMUNITY_SERVER_NOT_FOUND" }, 404);
      }
      return json({ error: "COMMUNITY_AGENT_UNAVAILABLE" }, 503);
    }
  };
}
