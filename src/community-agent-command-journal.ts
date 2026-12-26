import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { CommunityAgentCommand } from "./postgres-community-agent-store.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RESULT_CODE = /^[a-z0-9_]{1,64}$/;
const OPERATIONS = new Set(["server.start", "server.stop", "server.restart", "server.status.refresh"]);

export type CommunityAgentJournalStatus =
  | "received"
  | "accepted"
  | "running"
  | "succeeded"
  | "failed"
  | "rejected"
  | "reconciliation_required";

export interface CommunityAgentExecutionBaseline {
  state: "stopped" | "starting" | "running" | "stopping" | "failed" | "unknown";
  mainPid: number;
  capturedAt: string;
}

export interface CommunityAgentJournalEntry {
  command: CommunityAgentCommand;
  status: CommunityAgentJournalStatus;
  receivedAt: string;
  updatedAt: string;
  resultCode?: string;
  safeMessage?: string;
  executionBaseline?: CommunityAgentExecutionBaseline;
  reportedAt?: string;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const object = value as Record<string, unknown>;
  return "{" + Object.keys(object).sort().map(key =>
    JSON.stringify(key) + ":" + canonical(object[key])).join(",") + "}";
}

function validateCommand(value: CommunityAgentCommand): CommunityAgentCommand {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !UUID.test(value.commandId) || !UUID.test(value.communityServerId) ||
      !OPERATIONS.has(value.operation) || value.protocolVersion !== 1 ||
      typeof value.issuedAt !== "string" || !Number.isFinite(Date.parse(value.issuedAt)) ||
      typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt)) ||
      Date.parse(value.expiresAt) <= Date.parse(value.issuedAt) ||
      typeof value.idempotencyKey !== "string" ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(value.idempotencyKey) ||
      typeof value.parameters !== "object" || value.parameters === null || Array.isArray(value.parameters) ||
      Object.getPrototypeOf(value.parameters) !== Object.prototype) {
    throw new TypeError("Invalid Community Agent command for durable journal.");
  }
  let serialized: string | undefined;
  try { serialized = JSON.stringify(value); } catch { throw new TypeError("Command is not JSON serializable."); }
  if (typeof serialized !== "string" || serialized.length > 16_384) {
    throw new TypeError("Command exceeds the durable journal size limit.");
  }
  const normalized = JSON.parse(serialized) as CommunityAgentCommand;
  normalized.commandId = normalized.commandId.toLowerCase();
  normalized.communityServerId = normalized.communityServerId.toLowerCase();
  return normalized;
}

function validateEntry(value: unknown, commandId: string): CommunityAgentJournalEntry {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Community Agent journal record is malformed.");
  }
  const entry = value as CommunityAgentJournalEntry;
  if (!entry.command || entry.command.commandId !== commandId ||
      !["received", "accepted", "running", "succeeded", "failed", "rejected", "reconciliation_required"].includes(entry.status) ||
      typeof entry.receivedAt !== "string" || !Number.isFinite(Date.parse(entry.receivedAt)) ||
      typeof entry.updatedAt !== "string" || !Number.isFinite(Date.parse(entry.updatedAt)) ||
      (entry.resultCode !== undefined && (typeof entry.resultCode !== "string" || !RESULT_CODE.test(entry.resultCode))) ||
      (entry.safeMessage !== undefined && (typeof entry.safeMessage !== "string" || entry.safeMessage.length > 1000 ||
        /[\\u0000-\\u001f\\u007f]/.test(entry.safeMessage))) ||
      (entry.reportedAt !== undefined &&
        ((entry.status !== "succeeded" && entry.status !== "failed") ||
         typeof entry.reportedAt !== "string" || !Number.isFinite(Date.parse(entry.reportedAt)))) ||
      (entry.executionBaseline !== undefined &&
        (typeof entry.executionBaseline !== "object" || entry.executionBaseline === null ||
         !["stopped", "starting", "running", "stopping", "failed", "unknown"].includes(entry.executionBaseline.state) ||
         !Number.isSafeInteger(entry.executionBaseline.mainPid) || entry.executionBaseline.mainPid < 0 ||
         typeof entry.executionBaseline.capturedAt !== "string" ||
         !Number.isFinite(Date.parse(entry.executionBaseline.capturedAt)))) {
    throw new Error("Community Agent journal record is malformed.");
  }
  validateCommand(entry.command);
  return entry;
}

/**
 * Single-process, crash-durable command journal for the Linux Community Agent.
 * The caller must initialize it before use and must not run multiple Agent
 * processes against the same journal directory.
 */
export class CommunityAgentCommandJournal {
  private initialized = false;
  private tail: Promise<void> = Promise.resolve();
  private readonly terminalRetentionMs: number;

  constructor(private readonly directory: string, terminalRetentionMs = 7 * 24 * 60 * 60 * 1000) {
    if (typeof directory !== "string" || directory.length < 1) {
      throw new TypeError("A journal directory is required.");
    }
    if (!Number.isSafeInteger(terminalRetentionMs) || terminalRetentionMs < 60_000 ||
        terminalRetentionMs > 90 * 24 * 60 * 60 * 1000) {
      throw new RangeError("Journal terminal retention must be between one minute and 90 days.");
    }
    this.terminalRetentionMs = terminalRetentionMs;
  }

  private async exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(resolve => { release = resolve; });
    await previous;
    try { return await operation(); }
    finally { release(); }
  }

  private ensureInitialized(): void {
    if (!this.initialized) throw new Error("Community Agent journal is not initialized.");
  }

  async initialize(): Promise<void> {
    await this.exclusive(async () => {
      if (this.initialized) return;
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const directoryStat = await lstat(this.directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
        throw new Error("Community Agent journal path must be a real directory.");
      }
      if (typeof process.getuid === "function" && directoryStat.uid !== process.getuid()) {
        throw new Error("Community Agent journal directory must be owned by the Agent user.");
      }
      await chmod(this.directory, 0o700);
      const names = await readdir(this.directory);
      const terminalCutoff = Date.now() - this.terminalRetentionMs;
      let removedTerminalRecord = false;
      for (const name of names.filter(item => item.endsWith(".json")).sort()) {
        const commandId = name.slice(0, -5);
        if (!UUID.test(commandId)) throw new Error("Unexpected file in Community Agent journal directory.");
        const entry = await this.readRecord(commandId);
        if (entry?.status === "running") {
          await this.writeRecord({
            ...entry,
            status: "reconciliation_required",
            resultCode: "agent_restarted_mid_operation",
            safeMessage: "Agent restarted while the command was in progress.",
            updatedAt: new Date().toISOString(),
          });
        } else if (entry && (entry.status === "rejected" ||
            ((entry.status === "succeeded" || entry.status === "failed") && entry.reportedAt !== undefined)) &&
            Date.parse(entry.updatedAt) < terminalCutoff) {
          await unlink(this.recordPath(commandId));
          removedTerminalRecord = true;
        }
      }
      if (removedTerminalRecord) {
        const directoryHandle = await open(this.directory, "r");
        try { await directoryHandle.sync(); }
        finally { await directoryHandle.close(); }
      }
      this.initialized = true;
    });
  }

  private recordPath(commandId: string): string {
    if (!UUID.test(commandId)) throw new TypeError("Invalid command ID.");
    return join(this.directory, commandId.toLowerCase() + ".json");
  }

  private async readRecord(commandId: string): Promise<CommunityAgentJournalEntry | null> {
    const path = this.recordPath(commandId);
    let info;
    try { info = await lstat(path); }
    catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 ||
        (typeof process.getuid === "function" && info.uid !== process.getuid())) {
      throw new Error("Community Agent journal record permissions or file type are unsafe.");
    }
    let parsed: unknown;
    try { parsed = JSON.parse(await readFile(path, "utf8")); }
    catch { throw new Error("Community Agent journal record is unreadable."); }
    return validateEntry(parsed, commandId.toLowerCase());
  }

  private async writeRecord(entry: CommunityAgentJournalEntry): Promise<void> {
    const target = this.recordPath(entry.command.commandId);
    const temporary = join(this.directory, "." + randomUUID() + ".tmp");
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(entry) + "\n", "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporary, target);
      const directoryHandle = await open(this.directory, "r");
      try { await directoryHandle.sync(); }
      finally { await directoryHandle.close(); }
    } catch (error) {
      await unlink(temporary).catch(() => undefined);
      throw error;
    }
  }

  async recordReceived(command: CommunityAgentCommand): Promise<{ entry: CommunityAgentJournalEntry; duplicate: boolean }> {
    this.ensureInitialized();
    return this.exclusive(async () => {
      const safeCommand = validateCommand(command);
      const existing = await this.readRecord(safeCommand.commandId);
      if (existing) {
        if (canonical(existing.command) !== canonical(safeCommand)) {
          throw new Error("COMMAND_ID_PAYLOAD_CONFLICT");
        }
        return { entry: existing, duplicate: true };
      }
      const now = new Date().toISOString();
      const entry: CommunityAgentJournalEntry = {
        command: safeCommand,
        status: "received",
        receivedAt: now,
        updatedAt: now,
      };
      await this.writeRecord(entry);
      return { entry, duplicate: false };
    });
  }

  async listPendingReports(): Promise<CommunityAgentJournalEntry[]> {
    this.ensureInitialized();
    return this.exclusive(async () => {
      const names = await readdir(this.directory);
      const entries: CommunityAgentJournalEntry[] = [];
      for (const name of names.filter(item => item.endsWith(".json")).sort()) {
        const commandId = name.slice(0, -5);
        if (!UUID.test(commandId)) throw new Error("Unexpected file in Community Agent journal directory.");
        const entry = await this.readRecord(commandId);
        if (entry && (entry.status === "succeeded" || entry.status === "failed") && entry.reportedAt === undefined) {
          entries.push(entry);
        }
      }
      return entries.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    });
  }

  async get(commandId: string): Promise<CommunityAgentJournalEntry | null> {
    this.ensureInitialized();
    return this.exclusive(() => this.readRecord(commandId));
  }

  async listUnfinished(): Promise<CommunityAgentJournalEntry[]> {
    this.ensureInitialized();
    return this.exclusive(async () => {
      const names = await readdir(this.directory);
      const entries: CommunityAgentJournalEntry[] = [];
      for (const name of names.filter(item => item.endsWith(".json")).sort()) {
        const commandId = name.slice(0, -5);
        if (!UUID.test(commandId)) throw new Error("Unexpected file in Community Agent journal directory.");
        const entry = await this.readRecord(commandId);
        if (entry && ["received", "accepted", "running", "reconciliation_required"].includes(entry.status)) {
          entries.push(entry);
        }
      }
      return entries.sort((a, b) => a.command.issuedAt.localeCompare(b.command.issuedAt));
    });
  }

  private async transition(
    commandId: string,
    next: CommunityAgentJournalStatus,
    resultCode?: string,
    safeMessage?: string,
    executionBaseline?: CommunityAgentExecutionBaseline,
  ): Promise<CommunityAgentJournalEntry> {
    this.ensureInitialized();
    return this.exclusive(async () => {
      const current = await this.readRecord(commandId);
      if (!current) throw new Error("COMMAND_NOT_FOUND");
      const allowed: Record<CommunityAgentJournalStatus, CommunityAgentJournalStatus[]> = {
        received: ["accepted", "rejected"],
        accepted: ["running", "failed", "reconciliation_required"],
        running: ["succeeded", "failed", "reconciliation_required"],
        reconciliation_required: ["succeeded", "failed"],
        succeeded: [],
        failed: [],
        rejected: [],
      };
      if (current.status === next && current.resultCode === resultCode && current.safeMessage === safeMessage) {
        if (next !== "running" || executionBaseline === undefined ||
            (current.executionBaseline !== undefined && canonical(current.executionBaseline) === canonical(executionBaseline))) {
          return current;
        }
        if (current.executionBaseline !== undefined) throw new Error("COMMAND_JOURNAL_BASELINE_CONFLICT");
        const updated = { ...current, executionBaseline, updatedAt: new Date().toISOString() };
        await this.writeRecord(updated);
        return updated;
      }
      if (!allowed[current.status].includes(next)) {
        throw new Error("COMMAND_JOURNAL_TRANSITION_CONFLICT");
      }
      const updated: CommunityAgentJournalEntry = {
        ...current,
        status: next,
        updatedAt: new Date().toISOString(),
        ...(resultCode === undefined ? {} : { resultCode }),
        ...(safeMessage === undefined ? {} : { safeMessage }),
        ...(executionBaseline === undefined ? {} : { executionBaseline }),
      };
      await this.writeRecord(updated);
      return updated;
    });
  }

  markAccepted(commandId: string): Promise<CommunityAgentJournalEntry> {
    return this.transition(commandId, "accepted");
  }

  markRejected(commandId: string, reasonCode: string): Promise<CommunityAgentJournalEntry> {
    if (!RESULT_CODE.test(reasonCode)) throw new TypeError("Invalid command rejection reason.");
    return this.transition(commandId, "rejected", reasonCode);
  }

  markRunning(commandId: string, executionBaseline?: CommunityAgentExecutionBaseline): Promise<CommunityAgentJournalEntry> {
    if (executionBaseline !== undefined &&
        (!executionBaseline || !["stopped", "starting", "running", "stopping", "failed", "unknown"].includes(executionBaseline.state) ||
         !Number.isSafeInteger(executionBaseline.mainPid) || executionBaseline.mainPid < 0 ||
         typeof executionBaseline.capturedAt !== "string" || !Number.isFinite(Date.parse(executionBaseline.capturedAt)))) {
      throw new TypeError("Invalid Community Agent execution baseline.");
    }
    return this.transition(commandId, "running", undefined, undefined, executionBaseline);
  }

  async markReported(commandId: string): Promise<CommunityAgentJournalEntry> {
    this.ensureInitialized();
    return this.exclusive(async () => {
      const current = await this.readRecord(commandId);
      if (!current) throw new Error("COMMAND_NOT_FOUND");
      if (current.status !== "succeeded" && current.status !== "failed") {
        throw new Error("COMMAND_REPORT_STATE_CONFLICT");
      }
      if (current.reportedAt !== undefined) return current;
      const reportedAt = new Date().toISOString();
      const updated = { ...current, reportedAt, updatedAt: reportedAt };
      await this.writeRecord(updated);
      return updated;
    });
  }

  markReconciliationRequired(commandId: string, reasonCode: string): Promise<CommunityAgentJournalEntry> {
    if (!RESULT_CODE.test(reasonCode)) throw new TypeError("Invalid reconciliation reason.");
    return this.transition(commandId, "reconciliation_required", reasonCode);
  }

  markCompleted(
    commandId: string,
    outcome: "succeeded" | "failed",
    resultCode: string,
    safeMessage?: string,
  ): Promise<CommunityAgentJournalEntry> {
    if (!RESULT_CODE.test(resultCode) ||
        (safeMessage !== undefined && (safeMessage.length > 1000 || /[\u0000-\u001f\u007f]/.test(safeMessage)))) {
      throw new TypeError("Invalid command completion result.");
    }
    return this.transition(commandId, outcome, resultCode, safeMessage);
  }
}
