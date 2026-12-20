import type { PSServer, PSServerDirectoryResponse } from "./contracts.js";
import { parsePSServer } from "./directory.js";

export interface RefreshableServerDirectoryStore {
  getSnapshot(): Promise<PSServerDirectoryResponse | null>;
  saveSnapshot(snapshot: PSServerDirectoryResponse): Promise<void>;
  markStale(): Promise<void>;
}

export interface NormalizedServerList {
  servers: PSServer[];
  truncated?: boolean;
  /** Set only when the upstream response explicitly proves the directory is empty. */
  allowEmpty?: boolean;
}

export interface ServerDirectoryRefreshOptions {
  store: RefreshableServerDirectoryStore;
  fetchPayload: () => Promise<unknown>;
  normalize: (payload: unknown) => NormalizedServerList;
  now?: () => number;
}

export type ServerDirectoryRefreshResult =
  | { status: "updated"; serverCount: number; generatedAt: number }
  | { status: "failed"; reason: "upstream" | "invalid_payload" | "storage" }
  | { status: "already_running" };

/**
 * Runs one refresh cycle. Upstream parsing is injected deliberately: no
 * undocumented Steam response fields are assumed by this module.
 *
 * A failed fetch/normalization never replaces the last known-good snapshot.
 * Empty snapshots require an explicit allowEmpty signal from a verified mapper.
 * The store is responsible for durable persistence in a production adapter.
 */
export function createServerDirectoryRefresher(
  options: ServerDirectoryRefreshOptions,
) {
  let running = false;

  return async function refreshServerDirectory(): Promise<ServerDirectoryRefreshResult> {
    if (running) return { status: "already_running" };
    running = true;

    try {
      let payload: unknown;
      try {
        payload = await options.fetchPayload();
      } catch {
        await markStaleSafely(options.store);
        return { status: "failed", reason: "upstream" };
      }

      let normalized: NormalizedServerList;
      let servers: PSServer[];
      let generatedAt: number;

      try {
        normalized = options.normalize(payload);
        if (!normalized || !Array.isArray(normalized.servers)) {
          throw new TypeError("Normalizer must return a server array.");
        }
        if (normalized.servers.length === 0 && normalized.allowEmpty !== true) {
          throw new TypeError("An empty directory requires explicit upstream confirmation.");
        }

        servers = normalized.servers.map(parsePSServer);
        const ids = new Set<string>();
        for (const server of servers) {
          if (ids.has(server.serverId)) {
            throw new TypeError("Normalized server list contains duplicate Steam IDs.");
          }
          ids.add(server.serverId);
        }

        generatedAt = (options.now ?? Date.now)();
        if (!Number.isFinite(generatedAt) || generatedAt < 0) {
          throw new TypeError("Refresh clock returned an invalid timestamp.");
        }
      } catch {
        await markStaleSafely(options.store);
        return { status: "failed", reason: "invalid_payload" };
      }

      const snapshot: PSServerDirectoryResponse = {
        schemaVersion: 1,
        generatedAt,
        stale: false,
        truncated: normalized.truncated === true,
        servers,
      };

      try {
        await options.store.saveSnapshot(snapshot);
      } catch {
        await markStaleSafely(options.store);
        return { status: "failed", reason: "storage" };
      }

      return { status: "updated", serverCount: servers.length, generatedAt };
    } finally {
      running = false;
    }
  };
}

async function markStaleSafely(
  store: RefreshableServerDirectoryStore,
): Promise<void> {
  try {
    await store.markStale();
  } catch {
    // Preserve the original refresh failure; never mask it with a stale-marker error.
  }
}
