import type {
  CommunityAgentHttpClient,
  CommunityAgentHeartbeatInput,
} from "./community-agent-http-client.js";
import type { CommunityAgentCommandProcessor } from "./community-agent-command-processor.js";

export interface CommunityAgentRuntimeLoopConfig {
  pollWaitSeconds?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

export interface CommunityAgentRuntimeLoopDependencies {
  client: Pick<CommunityAgentHttpClient, "heartbeat" | "poll">;
  processor: Pick<CommunityAgentCommandProcessor, "recover" | "processDelivered">;
  getHeartbeatSnapshot(): Promise<CommunityAgentHeartbeatInput>;
  onError?(loop: "heartbeat" | "command", code: string): void;
}

function safeErrorCode(error: unknown): string {
  const candidate = error instanceof Error ? error.message : "";
  return /^[A-Z][A-Z0-9_]{0,79}$/.test(candidate) ? candidate : "UNEXPECTED_ERROR";
}

function retryDelay(failures: number, baseMs: number, maxMs: number): number {
  const exponent = Math.min(Math.max(failures - 1, 0), 20);
  return Math.min(maxMs, baseMs * (2 ** exponent));
}

function sleep(milliseconds: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const finish = (elapsed: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(elapsed);
    };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(true), milliseconds);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs independent heartbeat and command loops. Signal handling and service
 * installation remain the responsibility of the outer daemon entry point.
 */
export class CommunityAgentRuntimeLoop {
  private readonly pollWaitSeconds: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;

  constructor(
    private readonly dependencies: CommunityAgentRuntimeLoopDependencies,
    config: CommunityAgentRuntimeLoopConfig = {},
  ) {
    this.pollWaitSeconds = config.pollWaitSeconds ?? 25;
    this.retryBaseMs = config.retryBaseMs ?? 1_000;
    this.retryMaxMs = config.retryMaxMs ?? 30_000;
    if (!Number.isSafeInteger(this.pollWaitSeconds) || this.pollWaitSeconds < 0 || this.pollWaitSeconds > 25) {
      throw new RangeError("Community Agent poll wait must be between zero and 25 seconds.");
    }
    if (!Number.isSafeInteger(this.retryBaseMs) || this.retryBaseMs < 100 || this.retryBaseMs > 10_000 ||
        !Number.isSafeInteger(this.retryMaxMs) || this.retryMaxMs < this.retryBaseMs || this.retryMaxMs > 120_000) {
      throw new RangeError("Community Agent retry bounds are invalid.");
    }
  }

  async run(signal: AbortSignal): Promise<void> {
    if (!(signal instanceof AbortSignal)) throw new TypeError("A daemon AbortSignal is required.");
    if (signal.aborted) return;
    await Promise.all([
      this.heartbeatLoop(signal),
      this.commandLoop(signal),
    ]);
  }

  private reportError(loop: "heartbeat" | "command", error: unknown): void {
    try { this.dependencies.onError?.(loop, safeErrorCode(error)); }
    catch { /* Logging failures must not terminate the control loops. */ }
  }

  private async heartbeatLoop(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        const snapshot = await this.dependencies.getHeartbeatSnapshot();
        if (signal.aborted) return;
        const response = await this.dependencies.client.heartbeat(snapshot);
        failures = 0;
        if (!(await sleep(response.nextHeartbeatSeconds * 1000, signal))) return;
      } catch (error) {
        this.reportError("heartbeat", error);
        failures += 1;
        if (!(await sleep(retryDelay(failures, this.retryBaseMs, this.retryMaxMs), signal))) return;
      }
    }
  }

  private async commandLoop(signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        // Recover ACKs, interrupted operations and unreported terminal results
        // before asking the backend for another command.
        await this.dependencies.processor.recover();
        if (signal.aborted) return;
        const command = await this.dependencies.client.poll(this.pollWaitSeconds);
        if (signal.aborted) return;
        if (command) await this.dependencies.processor.processDelivered(command);
        failures = 0;
      } catch (error) {
        this.reportError("command", error);
        failures += 1;
        if (!(await sleep(retryDelay(failures, this.retryBaseMs, this.retryMaxMs), signal))) return;
      }
    }
  }
}
