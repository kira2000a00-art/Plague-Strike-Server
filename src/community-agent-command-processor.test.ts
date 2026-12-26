import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CommunityAgentCommand } from "./postgres-community-agent-store.js";
import { CommunityAgentCommandJournal } from "./community-agent-command-journal.js";
import { CommunityAgentCommandProcessor } from "./community-agent-command-processor.js";
import type { CommunityAgentHttpClient } from "./community-agent-http-client.js";
import type { SystemdCommunityServerSupervisor, CommunityServerStatus } from "./community-agent-systemd-supervisor.js";

function command(operation: CommunityAgentCommand["operation"] = "server.start"): CommunityAgentCommand {
  return {
    commandId: randomUUID(),
    communityServerId: randomUUID(),
    operation,
    issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    idempotencyKey: randomUUID(),
    parameters: {},
    protocolVersion: 1,
  };
}

function status(state: CommunityServerStatus["state"], mainPid = 0): CommunityServerStatus {
  return { state, subState: state, mainPid, exitCode: 0 };
}

async function createJournal(): Promise<{ root: string; journal: CommunityAgentCommandJournal }> {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-processor-"));
  const journal = new CommunityAgentCommandJournal(root);
  await journal.initialize();
  return { root, journal };
}

test("processor journals before ACK, confirms running before execution, and persists result before reporting", async () => {
  const { root, journal } = await createJournal();
  try {
    const events: string[] = [];
    const client: Pick<CommunityAgentHttpClient, "acknowledge" | "reportResult"> = {
      async acknowledge(_id, state) { events.push("ack:" + state); return "accepted"; },
      async reportResult(input) { events.push("report:" + input.state); return "accepted"; },
    };
    const supervisor: Pick<SystemdCommunityServerSupervisor, "status" | "execute"> = {
      async status() { events.push("status:baseline"); return status("stopped"); },
      async execute(operation) {
        events.push("execute:" + operation);
        return status("running", 8123);
      },
    };
    const processor = new CommunityAgentCommandProcessor({ journal, client, supervisor });
    const item = command("server.start");

    assert.equal(await processor.processDelivered(item), "completed");
    assert.deepEqual(events, [
      "ack:accepted",
      "report:running",
      "status:baseline",
      "execute:server.start",
      "report:succeeded",
    ]);
    const saved = await journal.get(item.commandId);
    assert.equal(saved?.status, "succeeded");
    assert.equal(saved?.executionBaseline?.state, "stopped");
    assert.equal(saved?.executionBaseline?.mainPid, 0);
    assert.ok(saved?.reportedAt);
    assert.equal((await journal.listPendingReports()).length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("processor retries a lost ACK without executing before the ACK is confirmed", async () => {
  const { root, journal } = await createJournal();
  try {
    let ackCalls = 0;
    let executions = 0;
    const client: Pick<CommunityAgentHttpClient, "acknowledge" | "reportResult"> = {
      async acknowledge() {
        ackCalls += 1;
        if (ackCalls === 1) throw new Error("simulated lost ACK response");
        return "duplicate";
      },
      async reportResult() { return "accepted"; },
    };
    const supervisor: Pick<SystemdCommunityServerSupervisor, "status" | "execute"> = {
      async status() { return status("stopped"); },
      async execute() { executions += 1; return status("running", 8124); },
    };
    const processor = new CommunityAgentCommandProcessor({ journal, client, supervisor });
    const item = command();

    await assert.rejects(processor.processDelivered(item), /simulated lost ACK response/);
    assert.equal((await journal.get(item.commandId))?.status, "received");
    assert.equal(executions, 0);

    assert.equal(await processor.processDelivered(item), "completed");
    assert.equal(ackCalls, 2);
    assert.equal(executions, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("processor retries persisted terminal result reports after a lost HTTP response", async () => {
  const { root, journal } = await createJournal();
  try {
    let successReports = 0;
    const client: Pick<CommunityAgentHttpClient, "acknowledge" | "reportResult"> = {
      async acknowledge() { return "accepted"; },
      async reportResult(input) {
        if (input.state === "succeeded" && ++successReports === 1) {
          throw new Error("simulated lost result response");
        }
        return "duplicate";
      },
    };
    const supervisor: Pick<SystemdCommunityServerSupervisor, "status" | "execute"> = {
      async status() { return status("stopped"); },
      async execute() { return status("running", 8125); },
    };
    const processor = new CommunityAgentCommandProcessor({ journal, client, supervisor });
    const item = command();

    await assert.rejects(processor.processDelivered(item), /simulated lost result response/);
    assert.equal((await journal.get(item.commandId))?.status, "succeeded");
    assert.equal((await journal.listPendingReports()).length, 1);

    await processor.flushPendingReports();
    assert.equal(successReports, 2);
    assert.equal((await journal.listPendingReports()).length, 0);
    assert.ok((await journal.get(item.commandId))?.reportedAt);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("processor reconciles restart by comparing persisted MainPID and never blindly replays", async () => {
  const { root, journal } = await createJournal();
  try {
    const item = command("server.restart");
    await journal.recordReceived(item);
    await journal.markAccepted(item.commandId);
    await journal.markRunning(item.commandId, {
      state: "running",
      mainPid: 9001,
      capturedAt: new Date().toISOString(),
    });

    const restartedJournal = new CommunityAgentCommandJournal(root);
    await restartedJournal.initialize();
    let executions = 0;
    const reported: string[] = [];
    const client: Pick<CommunityAgentHttpClient, "acknowledge" | "reportResult"> = {
      async acknowledge() { return "accepted"; },
      async reportResult(input) {
        reported.push(input.state + ":" + (input.resultCode ?? ""));
        return "accepted";
      },
    };
    const supervisor: Pick<SystemdCommunityServerSupervisor, "status" | "execute"> = {
      async status() { return status("running", 9002); },
      async execute() { executions += 1; return status("running", 9003); },
    };
    const processor = new CommunityAgentCommandProcessor({
      journal: restartedJournal,
      client,
      supervisor,
    });

    await processor.recover();
    assert.equal(executions, 0);
    assert.equal((await restartedJournal.get(item.commandId))?.status, "succeeded");
    assert.ok(reported.includes("succeeded:reconciled_after_restart"));
    assert.equal((await restartedJournal.listPendingReports()).length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("processor reports unknown restart outcome when MainPID evidence is insufficient", async () => {
  const { root, journal } = await createJournal();
  try {
    const item = command("server.restart");
    await journal.recordReceived(item);
    await journal.markAccepted(item.commandId);
    await journal.markRunning(item.commandId, {
      state: "running",
      mainPid: 9001,
      capturedAt: new Date().toISOString(),
    });
    const restartedJournal = new CommunityAgentCommandJournal(root);
    await restartedJournal.initialize();
    let executions = 0;
    let resultCode = "";
    const client: Pick<CommunityAgentHttpClient, "acknowledge" | "reportResult"> = {
      async acknowledge() { return "accepted"; },
      async reportResult(input) {
        if (input.state === "failed") resultCode = input.resultCode ?? "";
        return "accepted";
      },
    };
    const supervisor: Pick<SystemdCommunityServerSupervisor, "status" | "execute"> = {
      async status() { return status("running", 9001); },
      async execute() { executions += 1; return status("running", 9001); },
    };
    const processor = new CommunityAgentCommandProcessor({
      journal: restartedJournal,
      client,
      supervisor,
    });

    await processor.recover();
    assert.equal(executions, 0);
    assert.equal(resultCode, "operation_outcome_unknown");
    assert.equal((await restartedJournal.get(item.commandId))?.status, "failed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("processor keeps interrupted command pending when systemd state cannot be verified", async () => {
  const { root, journal } = await createJournal();
  try {
    const item = command("server.stop");
    await journal.recordReceived(item);
    await journal.markAccepted(item.commandId);
    await journal.markRunning(item.commandId, {
      state: "running",
      mainPid: 9010,
      capturedAt: new Date().toISOString(),
    });
    const restartedJournal = new CommunityAgentCommandJournal(root);
    await restartedJournal.initialize();
    let resultReports = 0;
    const client: Pick<CommunityAgentHttpClient, "acknowledge" | "reportResult"> = {
      async acknowledge() { return "accepted"; },
      async reportResult(input) {
        if (input.state !== "running") resultReports += 1;
        return "accepted";
      },
    };
    const supervisor: Pick<SystemdCommunityServerSupervisor, "status" | "execute"> = {
      async status() { throw new Error("systemd temporarily unavailable"); },
      async execute() { throw new Error("must not execute during reconciliation"); },
    };
    const processor = new CommunityAgentCommandProcessor({
      journal: restartedJournal,
      client,
      supervisor,
    });

    await assert.rejects(processor.recover(), /SYSTEMD_RECONCILIATION_UNAVAILABLE/);
    assert.equal((await restartedJournal.get(item.commandId))?.status, "reconciliation_required");
    assert.equal((await restartedJournal.listUnfinished()).length, 1);
    assert.equal(resultReports, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
