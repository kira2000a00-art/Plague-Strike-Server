import type { ServerDirectoryRefreshResult } from "./refresh-service.js";

export type RefreshOperation = () => Promise<ServerDirectoryRefreshResult>;
export type RefreshWait = (milliseconds: number, signal: AbortSignal) => Promise<void>;

export interface ServerDirectoryRefreshLoopOptions {
  refresh: RefreshOperation;
  signal: AbortSignal;
  /** Delay after a successful refresh. Defaults to five minutes. */
  intervalMs?: number;
  /** First retry delay after a failed refresh. Defaults to thirty seconds. */
  initialRetryMs?: number;
  /** Maximum retry delay. Defaults to fifteen minutes. */
  maxRetryMs?: number;
  /** Injectable wait function for deterministic tests and host integration. */
  wait?: RefreshWait;
  /** Optional observer; observer failures are deliberately ignored. */
  onResult?: (result: ServerDirectoryRefreshResult, nextDelayMs: number) => void;
}

/**
 * Runs refreshes in a single sequential loop.
 *
 * It starts with one immediate refresh, waits between cycles, and applies
 * capped exponential backoff after failures. It never starts overlapping
 * cycles. Aborting stops future cycles; an in-flight refresh is allowed to
 * finish because the refresh operation currently has no cancellation contract.
 *
 * This module does not start itself. A trusted hosting process must call it.
 */
export async function runServerDirectoryRefreshLoop(
  options: ServerDirectoryRefreshLoopOptions,
): Promise<void> {
  const intervalMs = options.intervalMs ?? 5 * 60_000;
  const initialRetryMs = options.initialRetryMs ?? 30_000;
  const maxRetryMs = options.maxRetryMs ?? 15 * 60_000;

  assertPositiveInteger(intervalMs, "intervalMs");
  assertPositiveInteger(initialRetryMs, "initialRetryMs");
  assertPositiveInteger(maxRetryMs, "maxRetryMs");
  if (maxRetryMs < initialRetryMs) {
    throw new RangeError("maxRetryMs must be greater than or equal to initialRetryMs.");
  }

  const wait = options.wait ?? abortableWait;
  let retryDelayMs = initialRetryMs;

  while (!options.signal.aborted) {
    let result: ServerDirectoryRefreshResult;
    try {
      result = await options.refresh();
    } catch {
      result = { status: "failed", reason: "upstream" };
    }

    const nextDelayMs =
      result.status === "updated"
        ? intervalMs
        : Math.min(retryDelayMs, maxRetryMs);

    try {
      options.onResult?.(result, nextDelayMs);
    } catch {
      // Observability must not terminate the refresh loop.
    }

    if (result.status === "updated") {
      retryDelayMs = initialRetryMs;
    } else {
      retryDelayMs = Math.min(retryDelayMs * 2, maxRetryMs);
    }

    if (options.signal.aborted) return;

    try {
      await wait(nextDelayMs, options.signal);
    } catch {
      if (options.signal.aborted) return;
      throw new Error("Refresh loop wait failed.");
    }
  }
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(name + " must be a positive safe integer.");
  }
}

const abortableWait: RefreshWait = (milliseconds, signal) =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);

    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });
