import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CommunityAgentCommand } from "./postgres-community-agent-store.js";
import { CommunityAgentCommandJournal } from "./community-agent-command-journal.js";

function command(overrides: Partial<CommunityAgentCommand> = {}): CommunityAgentCommand {
  const issuedAt = new Date(Date.now() - 1000).toISOString();
  return {
    commandId: randomUUID(),
    communityServerId: randomUUID(),
    operation: "server.restart",
    issuedAt,
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
    idempotencyKey: "journal-test-1",
    parameters: {},
    protocolVersion: 1,
    ...overrides,
  };
}

test("Community Agent command journal survives restart, deduplicates delivery, and persists state transitions", async () => {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-journal-"));
  const directory = join(root, "commands");
  try {
    const first = new CommunityAgentCommandJournal(directory);
    await first.initialize();
    const original = command();

    const received = await first.recordReceived(original);
    assert.equal(received.duplicate, false);
    assert.equal(received.entry.status, "received");

    await first.markAccepted(original.commandId);
    const baseline = { state: "running" as const, mainPid: 4321, capturedAt: new Date().toISOString() };
    await first.markRunning(original.commandId, baseline);

    const restarted = new CommunityAgentCommandJournal(directory);
    await restarted.initialize();
    const duplicate = await restarted.recordReceived({ ...original, parameters: {} });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.entry.status, "reconciliation_required");

    const pending = await restarted.listUnfinished();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.status, "reconciliation_required");
    assert.deepEqual(pending[0]?.executionBaseline, baseline);

    const reconciled = await restarted.markCompleted(
      original.commandId, "succeeded", "reconciled_after_restart", "Process state verified after restart.",
    );
    assert.equal(reconciled.status, "succeeded");
    assert.equal((await restarted.listUnfinished()).length, 0);

    const repeated = await restarted.markCompleted(
      original.commandId, "succeeded", "reconciled_after_restart", "Process state verified after restart.",
    );
    assert.equal(repeated.status, "succeeded");
    assert.equal((await restarted.listPendingReports()).length, 1);
    const reported = await restarted.markReported(original.commandId);
    assert.ok(reported.reportedAt);
    assert.equal((await restarted.listPendingReports()).length, 0);
    assert.equal((await restarted.markReported(original.commandId)).reportedAt, reported.reportedAt);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Community Agent journal rejects command ID payload conflicts and illegal state transitions", async () => {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-journal-"));
  try {
    const journal = new CommunityAgentCommandJournal(root);
    await journal.initialize();
    const original = command();
    await journal.recordReceived(original);

    await assert.rejects(
      journal.recordReceived({ ...original, operation: "server.stop" }),
      /COMMAND_ID_PAYLOAD_CONFLICT/,
    );
    await assert.rejects(
      journal.markRunning(original.commandId),
      /COMMAND_JOURNAL_TRANSITION_CONFLICT/,
    );
    assert.equal((await journal.get(original.commandId))?.status, "received");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Community Agent journal refuses symlinked and malformed command records", async () => {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-journal-"));
  try {
    const journal = new CommunityAgentCommandJournal(root);
    await journal.initialize();

    const symlinkId = randomUUID();
    const target = join(root, "target.json");
    await writeFile(target, JSON.stringify({ unsafe: true }), { mode: 0o600 });
    await symlink(target, join(root, symlinkId + ".json"));
    await assert.rejects(journal.get(symlinkId), /permissions or file type are unsafe/);

    const malformedId = randomUUID();
    await writeFile(join(root, malformedId + ".json"), "{not-json", { mode: 0o600 });
    await assert.rejects(journal.get(malformedId), /record is unreadable/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Community Agent journal enforces private directory and record permissions", async () => {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-journal-"));
  try {
    const directory = join(root, "private");
    const journal = new CommunityAgentCommandJournal(directory);
    await journal.initialize();
    const entry = await journal.recordReceived(command());

    const directoryStat = await stat(directory);
    const recordStat = await stat(join(directory, entry.entry.command.commandId + ".json"));
    assert.equal(directoryStat.mode & 0o777, 0o700);
    assert.equal(recordStat.mode & 0o777, 0o600);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Community Agent journal prunes old terminal records but retains unfinished commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-journal-"));
  try {
    const journal = new CommunityAgentCommandJournal(root, 60_000);
    await journal.initialize();
    const rejectedCommand = command();
    const unreportedCommand = command();
    const unfinishedCommand = command();
    await journal.recordReceived(rejectedCommand);
    await journal.markRejected(rejectedCommand.commandId, "unsupported_operation");
    await journal.recordReceived(unreportedCommand);
    await journal.markAccepted(unreportedCommand.commandId);
    await journal.markRunning(unreportedCommand.commandId);
    await journal.markCompleted(unreportedCommand.commandId, "succeeded", "process_started");
    await journal.recordReceived(unfinishedCommand);

    const oldTimestamp = new Date(Date.now() - 120_000).toISOString();
    const rejectedPath = join(root, rejectedCommand.commandId + ".json");
    const rejectedRecord = JSON.parse(await readFile(rejectedPath, "utf8")) as Record<string, unknown>;
    rejectedRecord.updatedAt = oldTimestamp;
    await writeFile(rejectedPath, JSON.stringify(rejectedRecord), { mode: 0o600 });
    const unreportedPath = join(root, unreportedCommand.commandId + ".json");
    const unreportedRecord = JSON.parse(await readFile(unreportedPath, "utf8")) as Record<string, unknown>;
    unreportedRecord.updatedAt = oldTimestamp;
    await writeFile(unreportedPath, JSON.stringify(unreportedRecord), { mode: 0o600 });

    const restarted = new CommunityAgentCommandJournal(root, 60_000);
    await restarted.initialize();
    assert.equal(await restarted.get(rejectedCommand.commandId), null);
    assert.equal((await restarted.get(unreportedCommand.commandId))?.status, "succeeded");
    assert.equal((await restarted.listPendingReports()).length, 1);
    assert.equal((await restarted.get(unfinishedCommand.commandId))?.status, "received");

    await restarted.markReported(unreportedCommand.commandId);
    const reportedRecord = JSON.parse(await readFile(unreportedPath, "utf8")) as Record<string, unknown>;
    reportedRecord.updatedAt = oldTimestamp;
    reportedRecord.reportedAt = oldTimestamp;
    await writeFile(unreportedPath, JSON.stringify(reportedRecord), { mode: 0o600 });
    const finalRestart = new CommunityAgentCommandJournal(root, 60_000);
    await finalRestart.initialize();
    assert.equal(await finalRestart.get(unreportedCommand.commandId), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Community Agent journal canonicalizes uppercase UUIDs before writing", async () => {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-journal-"));
  try {
    const journal = new CommunityAgentCommandJournal(root);
    await journal.initialize();
    const original = command({
      commandId: randomUUID().toUpperCase(),
      communityServerId: randomUUID().toUpperCase(),
    });
    const saved = await journal.recordReceived(original);
    assert.equal(saved.entry.command.commandId, original.commandId.toLowerCase());
    assert.equal((await journal.get(original.commandId.toLowerCase()))?.command.communityServerId,
      original.communityServerId.toLowerCase());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("Community Agent journal validates and preserves execution baselines and report acknowledgements", async () => {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-journal-"));
  try {
    const journal = new CommunityAgentCommandJournal(root);
    await journal.initialize();
    const original = command({ operation: "server.restart" });
    await journal.recordReceived(original);
    await journal.markAccepted(original.commandId);
    const baseline = { state: "running" as const, mainPid: 5001, capturedAt: new Date().toISOString() };
    await journal.markRunning(original.commandId, baseline);
    await assert.rejects(
      journal.markRunning(original.commandId, { ...baseline, mainPid: 5002 }),
      /COMMAND_JOURNAL_BASELINE_CONFLICT/,
    );

    const restarted = new CommunityAgentCommandJournal(root);
    await restarted.initialize();
    const entry = await restarted.get(original.commandId);
    assert.equal(entry?.status, "reconciliation_required");
    assert.deepEqual(entry?.executionBaseline, baseline);
    await restarted.markCompleted(original.commandId, "failed", "operation_outcome_unknown");
    await assert.rejects(
      restarted.markReported(randomUUID()),
      /COMMAND_NOT_FOUND/,
    );
    assert.equal((await restarted.listPendingReports()).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
