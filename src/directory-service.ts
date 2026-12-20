import type { PSServer, PSServerDirectoryResponse } from "./contracts.js";
import { parsePSServer } from "./directory.js";
import type { DirectorySnapshotStore } from "./directory-snapshot-store.js";
import type { DirectoryQueryExecutor } from "./directory-query-executor.js";
import type { DirectoryRefreshCoordinator } from "./postgres-directory-refresh-coordinator.js";

export interface CommunityDirectoryProvider {
  fetchServers(executor?: DirectoryQueryExecutor): Promise<readonly unknown[]>;
}

export interface DirectoryServiceConfig {
  maxServers?: number;
  staleAfterSeconds?: number;
  refreshIntervalSeconds?: number;
  now?: () => number;
  refreshCoordinator?: DirectoryRefreshCoordinator;
}

export class DirectoryUnavailableError extends Error {
  constructor() {
    super("Community server directory is not available.");
    this.name = "DirectoryUnavailableError";
  }
}

export class CommunityDirectoryService {
  private readonly maxServers: number;
  private readonly staleAfterMs: number;
  private readonly refreshIntervalMs: number;
  private readonly now: () => number;
  private readonly refreshCoordinator: DirectoryRefreshCoordinator | undefined;
  private lastRefreshAttemptAt: number | null = null;
  private refreshInFlight: Promise<PSServerDirectoryResponse> | null = null;
  private refreshFailed = false;

  constructor(
    private readonly provider: CommunityDirectoryProvider,
    private readonly snapshots: DirectorySnapshotStore,
    config: DirectoryServiceConfig = {},
  ) {
    this.maxServers = config.maxServers ?? 5000;
    this.staleAfterMs = (config.staleAfterSeconds ?? 300) * 1000;
    this.refreshIntervalMs = (config.refreshIntervalSeconds ?? 15) * 1000;
    this.now = config.now ?? Date.now;
    this.refreshCoordinator = config.refreshCoordinator;
    if (!Number.isSafeInteger(this.maxServers) || this.maxServers < 1 || this.maxServers > 50000) {
      throw new TypeError("maxServers must be an integer from 1 to 50000.");
    }
    if (!Number.isSafeInteger(config.staleAfterSeconds ?? 300) ||
        (config.staleAfterSeconds ?? 300) < 1 || (config.staleAfterSeconds ?? 300) > 86400) {
      throw new TypeError("staleAfterSeconds must be an integer from 1 to 86400.");
    }
    if (!Number.isSafeInteger(config.refreshIntervalSeconds ?? 15) ||
        (config.refreshIntervalSeconds ?? 15) < 1 || (config.refreshIntervalSeconds ?? 15) > 3600) {
      throw new TypeError("refreshIntervalSeconds must be an integer from 1 to 3600.");
    }
  }

  async refreshIfDue(): Promise<PSServerDirectoryResponse> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const now = this.now();
    if (this.lastRefreshAttemptAt !== null && now - this.lastRefreshAttemptAt < this.refreshIntervalMs) {
      return this.getSnapshot();
    }
    this.lastRefreshAttemptAt = now;
    return this.refresh();
  }

  async refresh(): Promise<PSServerDirectoryResponse> {
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.refreshOnce();
    try { return await this.refreshInFlight; }
    finally { this.refreshInFlight = null; }
  }

  private async refreshOnce(): Promise<PSServerDirectoryResponse> {
    if (this.refreshCoordinator) {
      return this.refreshCoordinator.execute(
        async executor => {
          try {
            return await this.refreshFromProvider(executor);
          } catch (error) {
            this.refreshFailed = true;
            throw error;
          }
        },
        (executor, error) => this.useStaleSnapshot(executor, error),
        executor => this.getSnapshot(executor),
      );
    }

    try {
      return await this.refreshFromProvider();
    } catch (error) {
      this.refreshFailed = true;
      return this.useStaleSnapshot(undefined, error);
    }
  }

  private async refreshFromProvider(executor?: DirectoryQueryExecutor): Promise<PSServerDirectoryResponse> {
    const upstream = await this.provider.fetchServers(executor);
    if (!Array.isArray(upstream)) throw new TypeError("Directory provider returned a non-array result.");
    const parsed: PSServer[] = upstream.slice(0, this.maxServers).map(parsePSServer);
    const ids = new Set<string>();
    for (const server of parsed) {
      if (ids.has(server.serverId)) throw new TypeError("Directory provider returned duplicate server IDs.");
      ids.add(server.serverId);
    }
    const snapshot: PSServerDirectoryResponse = {
      schemaVersion: 1,
      generatedAt: this.now(),
      stale: false,
      truncated: upstream.length > this.maxServers,
      servers: parsed.slice(0, this.maxServers),
    };
    await this.snapshots.save(snapshot, executor);
    this.refreshFailed = false;
    return snapshot;
  }

  private async useStaleSnapshot(
    executor: DirectoryQueryExecutor | undefined,
    originalError: unknown,
  ): Promise<PSServerDirectoryResponse> {
    let previous: PSServerDirectoryResponse | null;
    try { previous = await this.snapshots.load(executor); }
    catch { throw originalError; }
    if (!previous) throw new DirectoryUnavailableError();
    const stale = { ...previous, stale: true };
    await this.snapshots.save(stale, executor);
    return stale;
  }

  async getSnapshot(executor?: DirectoryQueryExecutor): Promise<PSServerDirectoryResponse> {
    const snapshot = await this.snapshots.load(executor);
    if (!snapshot) throw new DirectoryUnavailableError();
    const age = this.now() - snapshot.generatedAt;
    return { ...snapshot, stale: snapshot.stale || this.refreshFailed || age > this.staleAfterMs };
  }
}
