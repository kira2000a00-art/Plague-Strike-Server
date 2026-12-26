import assert from "node:assert/strict";
import test from "node:test";
import {
  SystemdCommunityServerSupervisor,
  type SystemdCommandExecutor,
} from "./community-agent-systemd-supervisor.js";

const unitName = "psz-community-server@test-01.service";

function statusOutput(activeState = "active", subState = "running"): string {
  return [
    "LoadState=loaded",
    "ActiveState=" + activeState,
    "SubState=" + subState,
    "MainPID=4321",
    "ExecMainStatus=0",
  ].join("\n") + "\n";
}

test("systemd supervisor maps each allowlisted operation to fixed argv without a shell", async () => {
  const calls: Array<{ executable: string; args: readonly string[]; timeoutMs: number }> = [];
  const executor: SystemdCommandExecutor = async (executable, args, timeoutMs) => {
    calls.push({ executable, args, timeoutMs });
    return { stdout: statusOutput(), stderr: "" };
  };
  const supervisor = new SystemdCommunityServerSupervisor({ unitName, executor });

  assert.equal((await supervisor.execute("server.start")).state, "running");
  assert.equal((await supervisor.execute("server.stop")).state, "running");
  assert.equal((await supervisor.execute("server.restart")).state, "running");
  assert.equal((await supervisor.execute("server.status.refresh")).state, "running");

  assert.deepEqual(calls.map(call => call.args), [
    ["--no-ask-password", "start", unitName],
    ["--no-pager", "show", "--property=LoadState", "--property=ActiveState",
      "--property=SubState", "--property=MainPID", "--property=ExecMainStatus", unitName],
    ["--no-ask-password", "stop", unitName],
    ["--no-pager", "show", "--property=LoadState", "--property=ActiveState",
      "--property=SubState", "--property=MainPID", "--property=ExecMainStatus", unitName],
    ["--no-ask-password", "restart", unitName],
    ["--no-pager", "show", "--property=LoadState", "--property=ActiveState",
      "--property=SubState", "--property=MainPID", "--property=ExecMainStatus", unitName],
    ["--no-pager", "show", "--property=LoadState", "--property=ActiveState",
      "--property=SubState", "--property=MainPID", "--property=ExecMainStatus", unitName],
  ]);
  assert.ok(calls.every(call => call.executable === "/usr/bin/systemctl" && call.timeoutMs === 60_000));
});

test("systemd supervisor maps process states and parses bounded status fields", async () => {
  for (const [active, sub, expected] of [
    ["inactive", "dead", "stopped"],
    ["activating", "start", "starting"],
    ["deactivating", "stop", "stopping"],
    ["failed", "failed", "failed"],
    ["active", "running", "running"],
    ["reloading", "reload", "unknown"],
  ] as const) {
    const supervisor = new SystemdCommunityServerSupervisor({
      unitName,
      executor: async () => ({ stdout: statusOutput(active, sub), stderr: "" }),
    });
    assert.equal((await supervisor.status()).state, expected);
  }
  const supervisor = new SystemdCommunityServerSupervisor({
    unitName,
    executor: async () => ({ stdout: statusOutput(), stderr: "" }),
  });
  assert.deepEqual(await supervisor.status(), {
    state: "running",
    subState: "running",
    mainPid: 4321,
    exitCode: 0,
  });
});

test("systemd supervisor rejects invalid unit names, executable paths, timeouts and unsupported operations", async () => {
  const executor: SystemdCommandExecutor = async () => ({ stdout: statusOutput(), stderr: "" });
  assert.throws(() => new SystemdCommunityServerSupervisor({ unitName: "psz.service; touch /tmp/x", executor }));
  assert.throws(() => new SystemdCommunityServerSupervisor({ unitName, systemctlPath: "systemctl", executor }));
  assert.throws(() => new SystemdCommunityServerSupervisor({ unitName, systemctlPath: "/usr/bin/../bin/systemctl", executor }));
  assert.throws(() => new SystemdCommunityServerSupervisor({ unitName, operationTimeoutMs: 999, executor }));
  const supervisor = new SystemdCommunityServerSupervisor({ unitName, executor });
  await assert.rejects(supervisor.execute("server.update" as never), /Unsupported Community Server operation/);
});

test("systemd supervisor rejects malformed and unloaded unit status", async () => {
  const malformed = new SystemdCommunityServerSupervisor({
    unitName,
    executor: async () => ({ stdout: "ActiveState=active\nSubState=running\n", stderr: "" }),
  });
  await assert.rejects(malformed.status(), /SYSTEMD_UNIT_NOT_LOADED/);

  const duplicate = new SystemdCommunityServerSupervisor({
    unitName,
    executor: async () => ({ stdout: statusOutput() + "MainPID=999\n", stderr: "" }),
  });
  await assert.rejects(duplicate.status(), /SYSTEMD_STATUS_INVALID/);

  const badPid = new SystemdCommunityServerSupervisor({
    unitName,
    executor: async () => ({ stdout: statusOutput().replace("MainPID=4321", "MainPID=-1"), stderr: "" }),
  });
  await assert.rejects(badPid.status(), /SYSTEMD_STATUS_INVALID/);
});

test("systemd supervisor serializes state-changing operations and releases lock after failure", async () => {
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  const executor: SystemdCommandExecutor = async (_executable, args) => {
    if (args[0] === "--no-ask-password" && first) {
      first = false;
      started();
      await gate;
    }
    return { stdout: statusOutput(), stderr: "" };
  };
  const supervisor = new SystemdCommunityServerSupervisor({ unitName, executor });
  const running = supervisor.execute("server.restart");
  await entered;
  await assert.rejects(supervisor.execute("server.stop"), /SYSTEMD_OPERATION_ALREADY_IN_PROGRESS/);
  release();
  assert.equal((await running).state, "running");

  const failing = new SystemdCommunityServerSupervisor({
    unitName,
    executor: async () => { throw new Error("private stderr should not escape"); },
  });
  await assert.rejects(failing.execute("server.start"), /SYSTEMD_COMMAND_FAILED/);
});
