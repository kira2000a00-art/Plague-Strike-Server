import { execFile } from "node:child_process";

export type CommunityServerProcessState =
  | "stopped" | "starting" | "running" | "stopping" | "failed" | "unknown";

export type CommunityServerOperation =
  | "server.start" | "server.stop" | "server.restart" | "server.status.refresh";

export interface SystemdCommandResult {
  stdout: string;
  stderr: string;
}

export type SystemdCommandExecutor = (
  executable: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<SystemdCommandResult>;

export interface SystemdCommunityServerSupervisorConfig {
  unitName: string;
  systemctlPath?: string;
  operationTimeoutMs?: number;
  executor?: SystemdCommandExecutor;
}

export interface CommunityServerStatus {
  state: CommunityServerProcessState;
  subState: string;
  mainPid: number;
  exitCode: number;
}

const UNIT_NAME = /^[A-Za-z0-9_.@:-]{1,180}\.service$/;
const SYSTEMCTL_PATH = /^\/[A-Za-z0-9_./-]+$/;
const MAX_OUTPUT_BYTES = 16 * 1024;

function defaultExecutor(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<SystemdCommandResult> {
  return new Promise((resolve, reject) => {
    execFile(executable, [...args], {
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGTERM",
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
      shell: false,
    }, (error, stdout, stderr) => {
      if (error) {
        const code = error.killed ? "SYSTEMD_COMMAND_TIMEOUT" :
          error.code === "ENOENT" ? "SYSTEMCTL_NOT_FOUND" : "SYSTEMD_COMMAND_FAILED";
        const failure = new Error(code);
        failure.name = "SystemdSupervisorError";
        reject(failure);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function parseStatus(output: string): CommunityServerStatus {
  if (typeof output !== "string" || output.length > MAX_OUTPUT_BYTES) {
    throw new Error("SYSTEMD_STATUS_INVALID");
  }
  const values = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) throw new Error("SYSTEMD_STATUS_INVALID");
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (!["LoadState", "ActiveState", "SubState", "MainPID", "ExecMainStatus"].includes(key) || values.has(key)) {
      throw new Error("SYSTEMD_STATUS_INVALID");
    }
    values.set(key, value);
  }
  const loadState = values.get("LoadState");
  const activeState = values.get("ActiveState");
  const subState = values.get("SubState");
  const pidText = values.get("MainPID");
  const exitText = values.get("ExecMainStatus");
  if (loadState !== "loaded") throw new Error("SYSTEMD_UNIT_NOT_LOADED");
  if (!activeState || !subState || pidText === undefined || exitText === undefined ||
      !/^\d+$/.test(pidText) || !/^\d+$/.test(exitText) ||
      !/^[A-Za-z0-9_.:-]{1,64}$/.test(subState)) {
    throw new Error("SYSTEMD_STATUS_INVALID");
  }
  const state: CommunityServerProcessState =
    activeState === "active" ? "running" :
    activeState === "activating" ? "starting" :
    activeState === "deactivating" ? "stopping" :
    activeState === "inactive" ? "stopped" :
    activeState === "failed" ? "failed" : "unknown";
  const mainPid = Number(pidText);
  const exitCode = Number(exitText);
  if (!Number.isSafeInteger(mainPid) || !Number.isSafeInteger(exitCode) ||
      mainPid < 0 || exitCode < 0) {
    throw new Error("SYSTEMD_STATUS_INVALID");
  }
  return { state, subState, mainPid, exitCode };
}

/**
 * Narrow systemd adapter. The unit name is trusted installation configuration,
 * never command payload data. The executor receives fixed argv and no shell.
 */
export class SystemdCommunityServerSupervisor {
  private activeOperation = false;
  private readonly systemctlPath: string;
  private readonly operationTimeoutMs: number;
  private readonly executor: SystemdCommandExecutor;

  constructor(private readonly config: SystemdCommunityServerSupervisorConfig) {
    if (!UNIT_NAME.test(config.unitName)) {
      throw new TypeError("A fixed, valid systemd service unit name is required.");
    }
    this.systemctlPath = config.systemctlPath ?? "/usr/bin/systemctl";
    if (!SYSTEMCTL_PATH.test(this.systemctlPath) || this.systemctlPath.includes("/../") ||
        this.systemctlPath.endsWith("/..")) {
      throw new TypeError("systemctl path must be an absolute executable path.");
    }
    this.operationTimeoutMs = config.operationTimeoutMs ?? 60_000;
    if (!Number.isSafeInteger(this.operationTimeoutMs) ||
        this.operationTimeoutMs < 1_000 || this.operationTimeoutMs > 180_000) {
      throw new RangeError("systemd operation timeout must be between one and 180 seconds.");
    }
    this.executor = config.executor ?? defaultExecutor;
  }

  private async run(args: readonly string[]): Promise<SystemdCommandResult> {
    try {
      return await this.executor(this.systemctlPath, args, this.operationTimeoutMs);
    } catch (error) {
      if (error instanceof Error && [
        "SYSTEMD_COMMAND_TIMEOUT", "SYSTEMCTL_NOT_FOUND", "SYSTEMD_COMMAND_FAILED",
      ].includes(error.message)) throw error;
      throw new Error("SYSTEMD_COMMAND_FAILED");
    }
  }

  async status(): Promise<CommunityServerStatus> {
    const result = await this.run([
      "--no-pager",
      "show",
      "--property=LoadState",
      "--property=ActiveState",
      "--property=SubState",
      "--property=MainPID",
      "--property=ExecMainStatus",
      this.config.unitName,
    ]);
    return parseStatus(result.stdout);
  }

  async execute(operation: CommunityServerOperation): Promise<CommunityServerStatus> {
    if (!["server.start", "server.stop", "server.restart", "server.status.refresh"].includes(operation)) {
      throw new TypeError("Unsupported Community Server operation.");
    }
    if (this.activeOperation) throw new Error("SYSTEMD_OPERATION_ALREADY_IN_PROGRESS");
    this.activeOperation = true;
    try {
      if (operation === "server.status.refresh") return await this.status();
      const action = operation === "server.start" ? "start" :
        operation === "server.stop" ? "stop" : "restart";
      await this.run(["--no-ask-password", action, this.config.unitName]);
      return await this.status();
    } finally {
      this.activeOperation = false;
    }
  }
}
