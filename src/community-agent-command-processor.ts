import type { CommunityAgentCommand } from "./postgres-community-agent-store.js";
import {
  CommunityAgentCommandJournal,
  type CommunityAgentJournalEntry,
} from "./community-agent-command-journal.js";
import type { CommunityAgentHttpClient } from "./community-agent-http-client.js";
import {
  SystemdCommunityServerSupervisor,
  type CommunityServerStatus,
  type CommunityServerOperation,
} from "./community-agent-systemd-supervisor.js";

export interface CommunityAgentCommandProcessorDependencies {
  journal: CommunityAgentCommandJournal;
  client: Pick<CommunityAgentHttpClient, "acknowledge" | "reportResult">;
  supervisor: Pick<SystemdCommunityServerSupervisor, "status" | "execute">;
}

export type CommunityAgentCommandProcessOutcome =
  | "completed"
  | "reconciled"
  | "awaiting_retry"
  | "already_terminal"
  | "already_running";

function isSupportedOperation(operation: CommunityAgentCommand["operation"]): operation is CommunityServerOperation {
  return operation === "server.start" || operation === "server.stop" ||
    operation === "server.restart" || operation === "server.status.refresh";
}

function expectedState(operation: CommunityAgentCommand["operation"]): CommunityServerStatus["state"] | null {
  if (operation === "server.start" || operation === "server.restart") return "running";
  if (operation === "server.stop") return "stopped";
  return null;
}

function failureResult(error: unknown): { resultCode: string; safeMessage: string } {
  const code = error instanceof Error ? error.message : "";
  if (code === "SYSTEMD_COMMAND_TIMEOUT") {
    return { resultCode: "systemd_command_timeout", safeMessage: "The dedicated server operation timed out." };
  }
  if (code === "SYSTEMD_UNIT_NOT_LOADED") {
    return { resultCode: "systemd_unit_unavailable", safeMessage: "The configured dedicated server unit is unavailable." };
  }
  if (code === "SYSTEMD_STATUS_INVALID") {
    return { resultCode: "systemd_status_invalid", safeMessage: "The dedicated server status could not be verified." };
  }
  return { resultCode: "systemd_command_failed", safeMessage: "The dedicated server operation failed." };
}

export class CommunityAgentCommandProcessor {
  constructor(private readonly dependencies: CommunityAgentCommandProcessorDependencies) {}

  async processDelivered(command: CommunityAgentCommand): Promise<CommunityAgentCommandProcessOutcome> {
    const recorded = await this.dependencies.journal.recordReceived(command);
    return this.processEntry(recorded.entry);
  }

  async recover(): Promise<void> {
    await this.flushPendingReports();
    const unfinished = await this.dependencies.journal.listUnfinished();
    for (const entry of unfinished) {
      await this.processEntry(entry);
    }
  }

  async flushPendingReports(): Promise<void> {
    const pending = await this.dependencies.journal.listPendingReports();
    for (const entry of pending) {
      await this.reportAndMark(entry);
    }
  }

  private async processEntry(entry: CommunityAgentJournalEntry): Promise<CommunityAgentCommandProcessOutcome> {
    if (entry.status === "succeeded" || entry.status === "failed" || entry.status === "rejected") {
      return "already_terminal";
    }
    if (entry.status === "running") return "already_running";
    if (entry.status === "reconciliation_required") return this.reconcile(entry);

    let current = entry;
    if (current.status === "received") {
      await this.dependencies.client.acknowledge(current.command.commandId, "accepted");
      current = await this.dependencies.journal.markAccepted(current.command.commandId);
    }
    if (current.status !== "accepted") return "awaiting_retry";
    return this.executeAccepted(current);
  }

  private async executeAccepted(entry: CommunityAgentJournalEntry): Promise<CommunityAgentCommandProcessOutcome> {
    const commandId = entry.command.commandId;

    if (!isSupportedOperation(entry.command.operation)) {
      await this.dependencies.journal.markCompleted(
        commandId,
        "failed",
        "unsupported_operation",
        "The received command operation is not supported by this Agent version.",
      );
      const failed = await this.dependencies.journal.get(commandId);
      if (failed) await this.reportAndMark(failed);
      return "completed";
    }

    // Confirm the backend's running transition before any local side effect.
    await this.dependencies.client.reportResult({ commandId, state: "running" });

    const baseline = await this.dependencies.supervisor.status();
    await this.dependencies.journal.markRunning(commandId, {
      state: baseline.state,
      mainPid: baseline.mainPid,
      capturedAt: new Date().toISOString(),
    });

    let result: CommunityServerStatus;
    try {
      result = await this.dependencies.supervisor.execute(entry.command.operation);
    } catch (error) {
      const failure = failureResult(error);
      await this.dependencies.journal.markCompleted(commandId, "failed", failure.resultCode, failure.safeMessage);
      const failed = await this.dependencies.journal.get(commandId);
      if (failed) await this.reportAndMark(failed);
      return "completed";
    }

    const target = expectedState(entry.command.operation);
    if (target !== null && result.state !== target) {
      await this.dependencies.journal.markCompleted(
        commandId,
        "failed",
        "target_state_not_reached",
        "The systemd operation returned without reaching the requested server state.",
      );
    } else {
      await this.dependencies.journal.markCompleted(
        commandId,
        "succeeded",
        entry.command.operation === "server.status.refresh" ? "status_refreshed" : "operation_completed",
        "The dedicated server operation completed and its state was verified.",
      );
    }

    const completed = await this.dependencies.journal.get(commandId);
    if (!completed) throw new Error("COMMAND_NOT_FOUND");
    await this.reportAndMark(completed);
    return "completed";
  }

  private async reconcile(entry: CommunityAgentJournalEntry): Promise<CommunityAgentCommandProcessOutcome> {
    const commandId = entry.command.commandId;
    let current: CommunityServerStatus;
    try {
      current = await this.dependencies.supervisor.status();
    } catch {
      // Without a trustworthy systemd snapshot, the operation outcome is still
      // unknown. Keep the checkpoint unfinished and retry reconciliation later.
      throw new Error("SYSTEMD_RECONCILIATION_UNAVAILABLE");
    }

    const baseline = entry.executionBaseline;
    const operation = entry.command.operation;
    let confirmed = operation === "server.status.refresh";
    if (operation === "server.start") confirmed = current.state === "running";
    if (operation === "server.stop") confirmed = current.state === "stopped";
    if (operation === "server.restart" && baseline && current.state === "running") {
      // A changed PID is the only positive evidence that a previously running
      // process was replaced. A running state alone cannot prove a restart.
      confirmed = baseline.state === "running" &&
        baseline.mainPid > 0 && current.mainPid > 0 && baseline.mainPid !== current.mainPid;
    }

    if (confirmed) {
      await this.dependencies.journal.markCompleted(
        commandId,
        "succeeded",
        "reconciled_after_restart",
        "The requested server state was verified after Agent restart.",
      );
    } else {
      await this.dependencies.journal.markCompleted(
        commandId,
        "failed",
        "operation_outcome_unknown",
        "The Agent restarted during this operation; its outcome could not be proven, so it was not replayed.",
      );
    }
    const completed = await this.dependencies.journal.get(commandId);
    if (completed) await this.reportAndMark(completed);
    return "reconciled";
  }

  private async reportAndMark(entry: CommunityAgentJournalEntry): Promise<void> {
    if (entry.status !== "succeeded" && entry.status !== "failed") {
      throw new Error("COMMAND_REPORT_STATE_CONFLICT");
    }
    await this.dependencies.client.reportResult({
      commandId: entry.command.commandId,
      state: entry.status,
      resultCode: entry.resultCode ?? "operation_outcome_unknown",
      ...(entry.safeMessage === undefined ? {} : { safeMessage: entry.safeMessage }),
    });
    await this.dependencies.journal.markReported(entry.command.commandId);
  }
}
