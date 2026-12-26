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
    await first.markRunning(original.commandId);

    const restarted = new CommunityAgentCommandJournal(directory);
    await restarted.initialize();
    const duplicate = await restarted.recordReceived({ ...original, parameters: {} });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.entry.status, "reconciliation_required");

    const pending = await restarted.listUnfinished();
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.status, "reconciliation_required");

    const reconciled = await restarted.markCompleted(
      original.commandId, "succeeded", "reconciled_after_restart", "Process state verified after restart.",
    );
    assert.equal(reconciled.status, "succeeded");
    assert.equal((await restarted.listUnfinished()).length, 0);

    const repeated = await restarted.markCompleted(
      original.commandId, "succeeded", "reconciled_after_restart", "Process state verified after restart.",
    );
    assert.equal(repeated.status, "succeeded");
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
    const completedCommand = command();
    const unfinishedCommand = command();
    await journal.recordReceived(completedCommand);
    await journal.markRejected(completedCommand.commandId, "unsupported_operation");
    await journal.recordReceived(unfinishedCommand);

    const recordPath = join(root, completedCommand.commandId + ".json");
    const stored = JSON.parse(await readFile(recordPath, "utf8")) as Record<string, unknown>;
    stored.updatedAt = new Date(Date.now() - 120_000).toISOString();
    await writeFile(recordPath, JSON.stringify(stored) + "\\n", { mode: 0o600 });

    const restarted = new CommunityAgentCommandJournal(root, 60_000);
    await restarted.initialize();
    assert.equal(await restarted.get(completedCommand.commandId), null);
    assert.equal((await restarted.get(unfinishedCommand.commandId))?.status, "received");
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
