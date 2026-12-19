import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PSServerDirectoryResponse } from "./contracts.js";
import type { RefreshableServerDirectoryStore } from "./refresh-service.js";
import { parsePSServer } from "./directory.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSnapshot(value: unknown): PSServerDirectoryResponse {
  if (!isRecord(value)) throw new TypeError("Snapshot must be an object.");
  if (
    value.schemaVersion !== 1 ||
    typeof value.generatedAt !== "number" ||
    !Number.isFinite(value.generatedAt) ||
    value.generatedAt < 0 ||
    typeof value.stale !== "boolean" ||
    typeof value.truncated !== "boolean" ||
    !Array.isArray(value.servers)
  ) {
    throw new TypeError("Snapshot metadata is invalid.");
  }

  const servers = value.servers.map(parsePSServer);
  const ids = new Set<string>();
  for (const server of servers) {
    if (ids.has(server.serverId)) {
      throw new TypeError("Snapshot contains duplicate Steam IDs.");
    }
    ids.add(server.serverId);
  }

  return {
    schemaVersion: 1,
    generatedAt: value.generatedAt,
    stale: value.stale,
    truncated: value.truncated,
    servers,
  };
}

/**
 * Atomic JSON-file persistence for a self-hosted runtime with a persistent
 * local volume. For ephemeral/serverless filesystems, use another store adapter.
 */
export class FileServerDirectoryStore implements RefreshableServerDirectoryStore {
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {
    if (!filePath.trim()) throw new TypeError("A snapshot file path is required.");
  }

  async getSnapshot(): Promise<PSServerDirectoryResponse | null> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return null;
      throw error;
    }

    try {
      return parseSnapshot(JSON.parse(raw) as unknown);
    } catch {
      // Never serve corrupt or structurally invalid persisted data.
      return null;
    }
  }

  async saveSnapshot(snapshot: PSServerDirectoryResponse): Promise<void> {
    const validated = parseSnapshot(snapshot);
    await this.withWriteLock(() => this.writeAtomically(validated));
  }

  async markStale(): Promise<void> {
    await this.withWriteLock(async () => {
      const snapshot = await this.getSnapshot();
      if (snapshot === null || snapshot.stale) return;
      await this.writeAtomically({ ...snapshot, stale: true });
    });
  }

  private async withWriteLock(operation: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.then(operation, operation);
    this.writeQueue = next.catch(() => undefined);
    await next;
  }

  private async writeAtomically(snapshot: PSServerDirectoryResponse): Promise<void> {
    const directory = dirname(this.filePath);
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    await mkdir(directory, { recursive: true, mode: 0o700 });

    try {
      await writeFile(temporaryPath, JSON.stringify(snapshot), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      await rename(temporaryPath, this.filePath);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
