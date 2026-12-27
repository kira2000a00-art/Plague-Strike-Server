import type { CommunityAgentCommand } from "./postgres-community-agent-store.js";

const TOKEN = /^psza_[A-Za-z0-9_-]{43}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AGENT_VERSION = /^[A-Za-z0-9._+-]{1,64}$/;
const RESULT_CODE = /^[a-z0-9_]{1,64}$/;
const OPERATIONS = new Set(["server.start", "server.stop", "server.restart", "server.status.refresh"]);
const PROCESS_STATES = new Set(["stopped", "starting", "running", "stopping", "failed", "unknown"]);

export interface CommunityAgentHeartbeatInput {
  agentVersion: string;
  serverProcessState: "stopped" | "starting" | "running" | "stopping" | "failed" | "unknown";
  serverBuild?: string;
  currentMap?: string;
  currentMode?: string;
  playerCount?: number;
  telemetry?: {
    cpuPercent?: number;
    memoryBytes?: number;
    diskFreeBytes?: number;
  };
}

export interface CommunityAgentHttpClientConfig {
  apiOrigin: string;
  agentCredential: string;
  processGeneration: string;
  requestTimeoutMs?: number;
  pollTimeoutMs?: number;
  fetcher?: typeof fetch;
}

export class CommunityAgentHttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = "CommunityAgentHttpError";
  }
}

function validateCommand(value: unknown): CommunityAgentCommand {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new CommunityAgentHttpError(502, "INVALID_COMMAND_RESPONSE");
  }
  const command = value as CommunityAgentCommand;
  if (!UUID.test(command.commandId) || !UUID.test(command.communityServerId) ||
      !OPERATIONS.has(command.operation) || command.protocolVersion !== 1 ||
      typeof command.issuedAt !== "string" || !Number.isFinite(Date.parse(command.issuedAt)) ||
      typeof command.expiresAt !== "string" || !Number.isFinite(Date.parse(command.expiresAt)) ||
      Date.parse(command.expiresAt) <= Date.parse(command.issuedAt) ||
      typeof command.idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(command.idempotencyKey) ||
      typeof command.parameters !== "object" || command.parameters === null || Array.isArray(command.parameters)) {
    throw new CommunityAgentHttpError(502, "INVALID_COMMAND_RESPONSE");
  }
  return command;
}

function validateHeartbeat(value: CommunityAgentHeartbeatInput): void {
  if (!value || typeof value !== "object" || !AGENT_VERSION.test(value.agentVersion) ||
      !PROCESS_STATES.has(value.serverProcessState) ||
      (value.serverBuild !== undefined && (typeof value.serverBuild !== "string" || !/^[A-Za-z0-9._+-]{1,64}$/.test(value.serverBuild))) ||
      (value.currentMap !== undefined && (typeof value.currentMap !== "string" || !/^[A-Za-z0-9._-]{1,96}$/.test(value.currentMap))) ||
      (value.currentMode !== undefined && (typeof value.currentMode !== "string" || !/^[A-Za-z0-9._-]{1,48}$/.test(value.currentMode))) ||
      (value.playerCount !== undefined && (!Number.isSafeInteger(value.playerCount) || value.playerCount < 0 || value.playerCount > 512))) {
    throw new TypeError("Invalid Community Agent heartbeat snapshot.");
  }
  const telemetry = value.telemetry;
  if (telemetry !== undefined &&
      (typeof telemetry !== "object" || telemetry === null || Array.isArray(telemetry) ||
       Object.keys(telemetry).some(key => !["cpuPercent", "memoryBytes", "diskFreeBytes"].includes(key)) ||
       (telemetry.cpuPercent !== undefined && (!Number.isFinite(telemetry.cpuPercent) || telemetry.cpuPercent < 0 || telemetry.cpuPercent > 100)) ||
       (telemetry.memoryBytes !== undefined && (!Number.isSafeInteger(telemetry.memoryBytes) || telemetry.memoryBytes < 0)) ||
       (telemetry.diskFreeBytes !== undefined && (!Number.isSafeInteger(telemetry.diskFreeBytes) || telemetry.diskFreeBytes < 0)))) {
    throw new TypeError("Invalid Community Agent heartbeat telemetry.");
  }
}

export class CommunityAgentHttpClient {
  private readonly fetcher: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly pollTimeoutMs: number;
  private heartbeatSequence = 0;
  private heartbeatActive = false;
  private pollActive = false;

  constructor(private readonly config: CommunityAgentHttpClientConfig) {
    let origin: URL;
    try { origin = new URL(config.apiOrigin); }
    catch { throw new TypeError("A valid HTTPS Community Agent API origin is required."); }
    if (origin.protocol !== "https:" || origin.origin !== config.apiOrigin ||
        origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password ||
        !TOKEN.test(config.agentCredential) || !UUID.test(config.processGeneration)) {
      throw new TypeError("Community Agent HTTP client configuration is invalid.");
    }
    this.requestTimeoutMs = config.requestTimeoutMs ?? 5_000;
    this.pollTimeoutMs = config.pollTimeoutMs ?? 35_000;
    if (!Number.isSafeInteger(this.requestTimeoutMs) || this.requestTimeoutMs < 250 || this.requestTimeoutMs > 15_000 ||
        !Number.isSafeInteger(this.pollTimeoutMs) || this.pollTimeoutMs <= 25_000 || this.pollTimeoutMs > 60_000) {
      throw new RangeError("Community Agent HTTP client timeouts are outside safe bounds.");
    }
    this.fetcher = config.fetcher ?? fetch;
  }

  private async post(path: string, body: Record<string, unknown>, timeoutMs = this.requestTimeoutMs): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetcher(new URL(path, this.config.apiOrigin), {
        method: "POST",
        headers: {
          authorization: "Bearer " + this.config.agentCredential,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: "error",
        cache: "no-store",
      });
      let payload: unknown;
      try { payload = await response.json(); }
      catch { throw new CommunityAgentHttpError(502, "INVALID_CONTROL_PLANE_RESPONSE"); }
      if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
        throw new CommunityAgentHttpError(502, "INVALID_CONTROL_PLANE_RESPONSE");
      }
      if (!response.ok) {
        const code = "error" in payload && typeof payload.error === "string"
          ? payload.error : "CONTROL_PLANE_REJECTED_REQUEST";
        throw new CommunityAgentHttpError(response.status, code);
      }
      return payload as Record<string, unknown>;
    } catch (error) {
      if (error instanceof CommunityAgentHttpError) throw error;
      throw new CommunityAgentHttpError(503, controller.signal.aborted ? "CONTROL_PLANE_TIMEOUT" : "CONTROL_PLANE_UNREACHABLE");
    } finally {
      clearTimeout(timer);
    }
  }

  async heartbeat(snapshot: CommunityAgentHeartbeatInput): Promise<{ serverTime: string; nextHeartbeatSeconds: number }> {
    if (this.heartbeatActive) throw new Error("HEARTBEAT_ALREADY_IN_PROGRESS");
    this.heartbeatActive = true;
    try {
      validateHeartbeat(snapshot);
      if (this.heartbeatSequence >= Number.MAX_SAFE_INTEGER) {
        throw new Error("Heartbeat sequence exhausted; create a new process generation.");
      }
      // Sequence numbers may skip after a lost response; the backend requires monotonicity, not contiguity.
      const sequence = ++this.heartbeatSequence;
      const payload = await this.post("/v1/community-agent/heartbeat", {
        protocolVersion: 1,
        agentVersion: snapshot.agentVersion,
        processGeneration: this.config.processGeneration,
        sequence,
        serverProcessState: snapshot.serverProcessState,
        ...(snapshot.serverBuild === undefined ? {} : { serverBuild: snapshot.serverBuild }),
        ...(snapshot.currentMap === undefined ? {} : { currentMap: snapshot.currentMap }),
        ...(snapshot.currentMode === undefined ? {} : { currentMode: snapshot.currentMode }),
        ...(snapshot.playerCount === undefined ? {} : { playerCount: snapshot.playerCount }),
        ...(snapshot.telemetry === undefined ? {} : { telemetry: snapshot.telemetry }),
      });
      if (payload.accepted !== true || typeof payload.serverTime !== "string" ||
          !Number.isFinite(Date.parse(payload.serverTime)) ||
          !Number.isSafeInteger(payload.nextHeartbeatSeconds) || (payload.nextHeartbeatSeconds as number) < 1 ||
          (payload.nextHeartbeatSeconds as number) > 120) {
        throw new CommunityAgentHttpError(502, "INVALID_HEARTBEAT_RESPONSE");
      }
      return { serverTime: payload.serverTime, nextHeartbeatSeconds: payload.nextHeartbeatSeconds as number };
    } finally {
      this.heartbeatActive = false;
    }
  }

  async poll(waitSeconds = 25): Promise<CommunityAgentCommand | null> {
    if (this.pollActive) throw new Error("POLL_ALREADY_IN_PROGRESS");
    if (!Number.isSafeInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > 25) {
      throw new RangeError("Community Agent poll wait must be from 0 to 25 seconds.");
    }
    this.pollActive = true;
    try {
      const payload = await this.post("/v1/community-agent/commands/poll", {
        protocolVersion: 1,
        processGeneration: this.config.processGeneration,
        waitSeconds,
      }, this.pollTimeoutMs);
      if (!Array.isArray(payload.commands) || payload.commands.length > 1) {
        throw new CommunityAgentHttpError(502, "INVALID_POLL_RESPONSE");
      }
      return payload.commands.length === 0 ? null : validateCommand(payload.commands[0]);
    } finally {
      this.pollActive = false;
    }
  }

  async acknowledge(commandId: string, state: "accepted" | "rejected", reasonCode?: string): Promise<"accepted" | "duplicate"> {
    if (!UUID.test(commandId) || (state !== "accepted" && state !== "rejected") ||
        (reasonCode !== undefined && !RESULT_CODE.test(reasonCode))) {
      throw new TypeError("Invalid Community Agent acknowledgement.");
    }
    const payload = await this.post("/v1/community-agent/commands/" + commandId.toLowerCase() + "/ack", {
      processGeneration: this.config.processGeneration,
      state,
      ...(reasonCode === undefined ? {} : { reasonCode }),
    });
    if (payload.status !== "accepted" && payload.status !== "duplicate") {
      throw new CommunityAgentHttpError(502, "INVALID_ACK_RESPONSE");
    }
    return payload.status;
  }

  async reportResult(input: {
    commandId: string;
    state: "running" | "succeeded" | "failed";
    resultCode?: string;
    safeMessage?: string;
  }): Promise<"accepted" | "duplicate"> {
    if (!UUID.test(input.commandId) || !["running", "succeeded", "failed"].includes(input.state) ||
        (input.resultCode !== undefined && !RESULT_CODE.test(input.resultCode)) ||
        (input.safeMessage !== undefined && (typeof input.safeMessage !== "string" || input.safeMessage.length > 1000 || /[\u0000-\u001f\u007f]/.test(input.safeMessage)))) {
      throw new TypeError("Invalid Community Agent command result.");
    }
    const payload = await this.post("/v1/community-agent/commands/" + input.commandId.toLowerCase() + "/result", {
      processGeneration: this.config.processGeneration,
      state: input.state,
      ...(input.resultCode === undefined ? {} : { resultCode: input.resultCode }),
      ...(input.safeMessage === undefined ? {} : { safeMessage: input.safeMessage }),
    });
    if (payload.status !== "accepted" && payload.status !== "duplicate") {
      throw new CommunityAgentHttpError(502, "INVALID_RESULT_RESPONSE");
    }
    return payload.status;
  }
}
