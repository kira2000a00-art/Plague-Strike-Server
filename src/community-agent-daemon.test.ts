import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runCommunityAgentDaemon } from "./community-agent-daemon.js";
import type { SystemdCommandExecutor } from "./community-agent-systemd-supervisor.js";

const token = "psza_" + "b".repeat(43);

test("daemon composes credentials, journal, HTTPS client, supervisor and runtime loop", async () => {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-daemon-"));
  try {
    const credentials = join(root, "credentials");
    const journal = join(root, "state", "commands");
    await mkdir(credentials, { recursive: true, mode: 0o700 });
    await writeFile(join(credentials, "COMMUNITY_AGENT_TOKEN"), token, { mode: 0o400 });

    const controller = new AbortController();
    let heartbeatSeenResolve!: () => void;
    const heartbeatSeen = new Promise<void>(resolve => { heartbeatSeenResolve = resolve; });
    const requests: Array<{ url: string; authorization: string | null }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      requests.push({ url, authorization: headers.get("authorization") });
      if (url.endsWith("/heartbeat")) {
        heartbeatSeenResolve();
        return new Response(JSON.stringify({
          accepted: true,
          serverTime: new Date().toISOString(),
          nextHeartbeatSeconds: 15,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/commands/poll")) {
        await heartbeatSeen;
        controller.abort();
        return new Response(JSON.stringify({ commands: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error("Unexpected Community Agent route.");
    };
    const systemdExecutor: SystemdCommandExecutor = async (_executable, args) => {
      if (args.includes("show")) {
        return {
          stdout: [
            "LoadState=loaded",
            "ActiveState=active",
            "SubState=running",
            "MainPID=4321",
            "ExecMainStatus=0",
          ].join("\n") + "\n",
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };

    await runCommunityAgentDaemon({
      environment: {
        PSZ_COMMUNITY_AGENT_API_ORIGIN: "https://api.example.test",
        PSZ_COMMUNITY_AGENT_VERSION: "0.1.0",
        PSZ_COMMUNITY_SERVER_UNIT: "psz-community-server@test-01.service",
        CREDENTIALS_DIRECTORY: credentials,
      },
      journalDirectory: journal,
      signal: controller.signal,
      fetcher,
      systemdExecutor,
    });

    assert.ok(requests.some(request => request.url.endsWith("/heartbeat")));
    assert.ok(requests.some(request => request.url.endsWith("/commands/poll")));
    assert.ok(requests.every(request => request.authorization === "Bearer " + token));
    assert.equal((await stat(journal)).mode & 0o777, 0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("daemon fails closed when systemd Agent credential is absent", async () => {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-daemon-"));
  try {
    const credentials = join(root, "credentials");
    await mkdir(credentials, { mode: 0o700 });
    const controller = new AbortController();
    let requests = 0;
    await assert.rejects(runCommunityAgentDaemon({
      environment: {
        PSZ_COMMUNITY_AGENT_API_ORIGIN: "https://api.example.test",
        PSZ_COMMUNITY_AGENT_VERSION: "0.1.0",
        PSZ_COMMUNITY_SERVER_UNIT: "psz-community-server@test-01.service",
        CREDENTIALS_DIRECTORY: credentials,
      },
      journalDirectory: join(root, "state", "commands"),
      signal: controller.signal,
      fetcher: async () => {
        requests += 1;
        return new Response("{}", { status: 200 });
      },
      systemdExecutor: async () => ({ stdout: "", stderr: "" }),
    }), /COMMUNITY_AGENT_CREDENTIAL_UNAVAILABLE/);
    assert.equal(requests, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
