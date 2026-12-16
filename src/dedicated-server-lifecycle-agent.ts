import { setTimeout as sleep } from "node:timers/promises";
import type { DedicatedServerHeartbeat } from "./dedicated-server-registry.js";
import type { MatchOutcome } from "./postgres-match-lifecycle-store.js";

const HEARTBEAT_TOKEN_PATTERN = /^pszsrv_[A-Za-z0-9_-]{43}$/;
const PROCESS_CREDENTIAL_PATTERN = /^pszproc_[A-Za-z0-9_-]{43}$/;
const MATCH_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OUTCOMES = new Set<MatchOutcome>(["team_0_win", "team_1_win", "draw", "no_contest"]);

export interface DedicatedServerLifecycleSnapshot {
  status: DedicatedServerHeartbeat["status"];
  currentPlayers: number;
}

export interface DedicatedServerLifecycleAgentConfig {
  apiOrigin: string;
  heartbeatToken: string;
  processCredential: string;
  processGeneration: number;
  heartbeatIntervalMs?: number;
  requestTimeoutMs?: number;
  maxControlPlaneSilenceMs?: number;
  fetcher?: typeof fetch;
  getSnapshot: () => DedicatedServerLifecycleSnapshot;
  onControlPlaneLost?: (reason: "heartbeat_failed" | "match_lease_renewal_failed") => void;
  onControlPlaneRestored?: () => void;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface DedicatedServerLifecycleAgent {
  run(signal: AbortSignal): Promise<void>;
  startMatch(matchId: string): Promise<void>;
  completeMatch(matchId: string, outcome: MatchOutcome): Promise<void>;
  getActiveMatchId(): string | null;
}

class LifecycleAgentHttpError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "LifecycleAgentHttpError";
  }
}

function validateConfig(config: DedicatedServerLifecycleAgentConfig): URL {
  let origin: URL;
  try { origin = new URL(config.apiOrigin); }
  catch { throw new TypeError("A valid HTTPS API origin is required."); }
  if (origin.protocol !== "https:" || origin.origin !== config.apiOrigin ||
      origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password ||
      typeof config.heartbeatToken !== "string" || !HEARTBEAT_TOKEN_PATTERN.test(config.heartbeatToken) ||
      typeof config.processCredential !== "string" || !PROCESS_CREDENTIAL_PATTERN.test(config.processCredential) ||
      !Number.isSafeInteger(config.processGeneration) || config.processGeneration < 1 ||
      typeof config.getSnapshot !== "function") {
    throw new TypeError("Dedicated Server lifecycle agent configuration is invalid.");
  }
  const interval = config.heartbeatIntervalMs ?? 20_000;
  const timeout = config.requestTimeoutMs ?? 5_000;
  const silence = config.maxControlPlaneSilenceMs ?? 60_000;
  if (!Number.isSafeInteger(interval) || interval < 1_000 || interval > 60_000 ||
      !Number.isSafeInteger(timeout) || timeout < 250 || timeout > 15_000 ||
      !Number.isSafeInteger(silence) || silence < timeout * 2 || silence > 90_000 ||
      silence <= interval) {
    throw new RangeError("Dedicated Server lifecycle timing is outside safe bounds.");
  }
  return origin;
}

export function createDedicatedServerLifecycleAgent(
  config: DedicatedServerLifecycleAgentConfig,
): DedicatedServerLifecycleAgent {
  const origin = validateConfig(config);
  const fetcher = config.fetcher ?? fetch;
  const intervalMs = config.heartbeatIntervalMs ?? 20_000;
  const timeoutMs = config.requestTimeoutMs ?? 5_000;
  const maxSilenceMs = config.maxControlPlaneSilenceMs ?? 60_000;
  const now = config.now ?? Date.now;
  const wait = config.wait ?? (async (ms, signal) => {
    try { await sleep(ms, undefined, { signal }); }
    catch { if (!signal.aborted) throw new Error("Lifecycle agent wait failed."); }
  });

  let heartbeatSequence = 0;
  let lastControlPlaneSuccessAt = now();
  let lastAcceptedHeartbeatAt = Number.NEGATIVE_INFINITY;
  let controlPlaneLost = false;
  let hasAcceptedHeartbeat = false;
  let activeMatchId: string | null = null;
  let lifecycleSequence = 0;
  let lifecycleQueue: Promise<void> = Promise.resolve();
  let runActive = false;

  const notifyLost = (reason: "heartbeat_failed" | "match_lease_renewal_failed") => {
    if (controlPlaneLost) return;
    controlPlaneLost = true;
    try { config.onControlPlaneLost?.(reason); } catch { /* observer cannot stop the watchdog */ }
  };
  const notifyRestored = () => {
    if (!controlPlaneLost) return;
    controlPlaneLost = false;
    try { config.onControlPlaneRestored?.(); } catch { /* observer cannot stop the watchdog */ }
  };

  async function post(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetcher(new URL(path, origin), {
        method: "POST",
        headers: {
          authorization: "Bearer " + config.heartbeatToken,
          "content-type": "application/json",
          "x-psz-process-credential": config.processCredential,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: "error",
        cache: "no-store",
      });
      let payload: unknown;
      try { payload = await response.json(); }
      catch { throw new LifecycleAgentHttpError("invalid_control_plane_response"); }
      if (!response.ok || typeof payload !== "object" || payload === null || Array.isArray(payload)) {
        const code = typeof payload === "object" && payload !== null &&
          "error" in payload && typeof payload.error === "string"
          ? payload.error : "control_plane_rejected_request";
        throw new LifecycleAgentHttpError(code);
      }
      return payload as Record<string, unknown>;
    } catch (error) {
      if (error instanceof LifecycleAgentHttpError) throw error;
      throw new LifecycleAgentHttpError("control_plane_unreachable");
    } finally {
      clearTimeout(timeout);
    }
  }

  async function sendHeartbeat(): Promise<void> {
    const snapshot = config.getSnapshot();
    if (!snapshot || !["starting", "ready", "draining", "unhealthy"].includes(snapshot.status) ||
        !Number.isSafeInteger(snapshot.currentPlayers) || snapshot.currentPlayers < 0 ||
        snapshot.currentPlayers > 256) {
      throw new TypeError("Dedicated Server snapshot is invalid.");
    }
    if (heartbeatSequence >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Heartbeat sequence is exhausted; rotate the process credential.");
    }
    const sequence = ++heartbeatSequence;
    const payload = await post("/internal/servers/heartbeat", {
      processGeneration: config.processGeneration,
      sequence,
      status: snapshot.status,
      currentPlayers: snapshot.currentPlayers,
    });
    if (payload.status !== "accepted") throw new LifecycleAgentHttpError("heartbeat_not_accepted");
    hasAcceptedHeartbeat = true;
    lastAcceptedHeartbeatAt = now();
  }

  function enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
    const next = lifecycleQueue.then(operation);
    lifecycleQueue = next.catch(() => undefined);
    return next;
  }

  async function sendLifecycle(
    matchId: string,
    event: "started" | "renew" | "completed",
    outcome?: MatchOutcome,
  ): Promise<void> {
    const body: Record<string, unknown> = {
      matchId,
      event,
      processGeneration: config.processGeneration,
      sequence: lifecycleSequence,
    };
    if (event === "completed" && outcome !== undefined) body.outcome = outcome;
    const payload = await post("/internal/matches/lifecycle", body);
    const expected = event === "renew" ? "renewed" : event;
    if (payload.status !== expected || payload.matchId !== matchId) {
      throw new LifecycleAgentHttpError("match_lifecycle_not_accepted");
    }
    if (lifecycleSequence >= Number.MAX_SAFE_INTEGER) {
      throw new Error("Match lifecycle sequence is exhausted.");
    }
    lifecycleSequence += 1;
  }

  return {
    async startMatch(matchId: string): Promise<void> {
      if (typeof matchId !== "string" || !MATCH_ID_PATTERN.test(matchId)) {
        throw new TypeError("Invalid match ID.");
      }
      await enqueueLifecycle(async () => {
        if (!hasAcceptedHeartbeat || now() - lastAcceptedHeartbeatAt >= maxSilenceMs) {
          throw new Error("A fresh accepted heartbeat is required before starting a match.");
        }
        if (activeMatchId !== null) throw new Error("A match is already active on this process.");
        lifecycleSequence = 0;
        await sendLifecycle(matchId, "started");
        activeMatchId = matchId;
        lastControlPlaneSuccessAt = now();
        notifyRestored();
      });
    },

    async completeMatch(matchId: string, outcome: MatchOutcome): Promise<void> {
      if (typeof matchId !== "string" || !MATCH_ID_PATTERN.test(matchId) || !OUTCOMES.has(outcome)) {
        throw new TypeError("Invalid match completion command.");
      }
      await enqueueLifecycle(async () => {
        if (activeMatchId !== matchId) throw new Error("The requested match is not active on this process.");
        await sendLifecycle(matchId, "completed", outcome);
        activeMatchId = null;
        lifecycleSequence = 0;
        lastControlPlaneSuccessAt = now();
        notifyRestored();
      });
    },

    getActiveMatchId(): string | null { return activeMatchId; },

    async run(signal: AbortSignal): Promise<void> {
      if (!(signal instanceof AbortSignal)) throw new TypeError("An AbortSignal is required.");
      if (runActive) throw new Error("Dedicated Server lifecycle agent is already running.");
      runActive = true;
      try {
        while (!signal.aborted) {
          let failureReason: "heartbeat_failed" | "match_lease_renewal_failed" = "heartbeat_failed";
          try {
            await sendHeartbeat();
            if (activeMatchId !== null) {
              failureReason = "match_lease_renewal_failed";
              await enqueueLifecycle(async () => {
                const matchId = activeMatchId;
                if (matchId !== null) await sendLifecycle(matchId, "renew");
              });
            }
            lastControlPlaneSuccessAt = now();
            notifyRestored();
          } catch {
            if (now() - lastControlPlaneSuccessAt >= maxSilenceMs) notifyLost(failureReason);
          }
          if (signal.aborted) return;
          try {
            await wait(intervalMs, signal);
          } catch {
            if (signal.aborted) return;
            throw new Error("Dedicated Server lifecycle agent wait failed.");
          }
        }
      } finally {
        runActive = false;
      }
    },
  };
}
