import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { PSServerDirectoryResponse } from "./contracts.js";
import type { DirectoryQueryExecutor } from "./directory-query-executor.js";
import { parsePSServer } from "./directory.js";

export interface DirectorySnapshotStore {
  load(executor?: DirectoryQueryExecutor): Promise<PSServerDirectoryResponse | null>;
  save(snapshot: PSServerDirectoryResponse, executor?: DirectoryQueryExecutor): Promise<void>;
}

function parseSnapshot(value: unknown): PSServerDirectoryResponse {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Directory snapshot must be an object.");
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1 || typeof record.generatedAt !== "number" ||
      !Number.isFinite(record.generatedAt) || record.generatedAt < 0 ||
      typeof record.stale !== "boolean" || typeof record.truncated !== "boolean" ||
      !Array.isArray(record.servers)) {
    throw new TypeError("Directory snapshot metadata is invalid.");
  }
  const servers = record.servers.map(parsePSServer);
  const ids = new Set<string>();
  for (const server of servers) {
    if (ids.has(server.serverId)) throw new TypeError("Directory snapshot contains duplicate server IDs.");
    ids.add(server.serverId);
  }
  return {
    schemaVersion: 1,
    generatedAt: record.generatedAt,
    stale: record.stale,
    truncated: record.truncated,
    servers,
  };
}

/** Atomic JSON snapshot storage for single-instance/self-hosted deployments. */
export class FileDirectorySnapshotStore implements DirectorySnapshotStore {
  constructor(private readonly filePath: string) {
    if (typeof filePath !== "string" || filePath.trim().length === 0) {
      throw new TypeError("Directory snapshot path is required.");
    }
  }

  async load(): Promise<PSServerDirectoryResponse | null> {
    let content: string;
    try {
      content = await readFile(this.filePath, "utf8");
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error &&
          (error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    let value: unknown;
    try { value = JSON.parse(content); }
    catch { throw new TypeError("Directory snapshot JSON is corrupt."); }
    return parseSnapshot(value);
  }

  async save(snapshot: PSServerDirectoryResponse): Promise<void> {
    const validated = parseSnapshot(snapshot);
    const directory = dirname(this.filePath);
    await mkdir(directory, { recursive: true });
    const temporaryPath = this.filePath + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temporaryPath, JSON.stringify(validated), { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(temporaryPath, this.filePath);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
