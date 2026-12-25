import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { access, appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import test from "node:test";
import { PostgresDedicatedServerRegistry } from "./dedicated-server-registry.js";
import { runMigrations } from "./migration-runner.js";

const databaseUrl = process.env.DATABASE_URL;
const workerEntry = resolve(process.cwd(), "dist/provider-operation-worker-main.js");
const canRunProcessIntegration = Boolean(databaseUrl) && existsSync(workerEntry);

async function waitFor(
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000,
  description = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

function waitForExit(child: ChildProcess, timeoutMs = 10_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Worker process did not exit within the shutdown deadline."));
    }, timeoutMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolveExit({ code, signal });
    });
    child.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

test("provider worker process recovers a crash after provider side effect and shuts down on SIGTERM", {
  skip: !canRunProcessIntegration,
}, async () => {
  const pool = new Pool({ connectionString: databaseUrl, max: 4 });
  const registry = new PostgresDedicatedServerRegistry(pool);
  const serverIds: string[] = [];
  const tempDirectory = await mkdtemp(join(tmpdir(), "psz-provider-worker-"));
  const stateDirectory = join(tempDirectory, "provider-state");
  const adapterPath = join(tempDirectory, "fake-provider-adapter.mjs");
  const callLogPath = join(stateDirectory, "calls.log");

  const adapterSource = `
import { access, appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function createDedicatedServerProviderAdapter({ signal }) {
  if (signal.aborted) throw new Error("startup_aborted");
  const stateDirectory = process.env.FAKE_PROVIDER_STATE_DIR;
  if (!stateDirectory) throw new Error("missing_test_state_directory");
  await mkdir(stateDirectory, { recursive: true });

  return {
    async terminateServer({ operationId, signal: operationSignal }) {
      if (operationSignal.aborted) throw new Error("operation_aborted");
      const marker = join(stateDirectory, operationId + ".done");
      let alreadyApplied = false;
      try {
        await access(marker);
        alreadyApplied = true;
      } catch {
        await writeFile(marker, "provider-side-effect-confirmed", { flag: "wx" });
      }

      await appendFile(join(stateDirectory, "calls.log"), alreadyApplied ? "reconciled\\n" : "executed\\n");
      if (!alreadyApplied && process.env.FAKE_PROVIDER_CRASH_AFTER_SIDE_EFFECT === "true") {
        process.kill(process.pid, "SIGKILL");
        await new Promise(() => {});
      }
      return { status: "terminated", confirmationId: "fake-provider:" + operationId };
    }
  };
}
`;

  let firstWorker: ChildProcess | undefined;
  let secondWorker: ChildProcess | undefined;
  try {
    await mkdir(stateDirectory, { recursive: true });
    await writeFile(adapterPath, adapterSource, "utf8");

    const migrationNames = (await readdir(new URL("../migrations/", import.meta.url)))
      .filter(name => /^\d{3,}_[a-z0-9_]+\.sql$/.test(name)).sort();
    const migrations = await Promise.all(migrationNames.map(async name => ({
      version: name.slice(0, name.indexOf("_")),
      name,
      sql: await readFile(new URL("../migrations/" + name, import.meta.url), "utf8"),
    })));
    await runMigrations(pool, migrations, "up");

    const server = await registry.provision({
      registrationRequestId: randomUUID(),
      providerServerId: "provider-worker-process-" + randomUUID(),
      region: "europe",
      buildId: "psz-test",
      gamePort: 27015,
      maxPlayers: 16,
      heartbeatToken: "pszsrv_" + randomBytes(32).toString("base64url"),
      admissionCredential: "pszproc_" + randomBytes(32).toString("base64url"),
    });
    if (typeof server === "string") throw new Error("Server registration conflicted unexpectedly.");
    serverIds.push(server.serverInstanceId);
    assert.equal(await registry.markDraining(server.serverInstanceId), "draining");
    const termination = await registry.markTerminated(server.serverInstanceId);
    assert.equal(typeof termination, "object");
    if (typeof termination === "string") throw new Error("Termination operation was not enqueued.");
    assert.equal(termination.status, "termination_queued");
    const operationId = termination.operationId;

    const workerEnvironment = {
      ...process.env,
      DATABASE_URL: databaseUrl!,
      DATABASE_SSL: "false",
      PROVIDER_WORKER_ADAPTER_MODULE: adapterPath,
      PROVIDER_WORKER_POLL_INTERVAL_MS: "250",
      PROVIDER_WORKER_BATCH_SIZE: "1",
      PROVIDER_WORKER_LEASE_SECONDS: "30",
      PROVIDER_WORKER_OPERATION_TIMEOUT_MS: "5000",
      PROVIDER_WORKER_MAX_ATTEMPTS: "3",
      FAKE_PROVIDER_STATE_DIR: stateDirectory,
      FAKE_PROVIDER_CRASH_AFTER_SIDE_EFFECT: "true",
    };

    const firstWorkerOutput: string[] = [];
    firstWorker = spawn(process.execPath, [workerEntry], {
      cwd: process.cwd(),
      env: workerEnvironment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    firstWorker.stdout?.on("data", chunk => firstWorkerOutput.push(String(chunk)));
    firstWorker.stderr?.on("data", chunk => firstWorkerOutput.push(String(chunk)));
    const firstExit = waitForExit(firstWorker);
    try {
      await waitFor(async () => {
        try {
          // The fake provider deliberately SIGKILLs the worker immediately after
          // persisting the side effect. Check the durable marker before exit state.
          await access(join(stateDirectory, operationId + ".done"));
          return true;
        } catch {
          if (firstWorker?.exitCode !== null || firstWorker?.signalCode !== null) {
            throw new Error("First provider worker exited before the fake provider side effect. " +
              `exitCode=${firstWorker?.exitCode}, signalCode=${firstWorker?.signalCode}. ` +
              `Output: ${firstWorkerOutput.join("").slice(-8_000)}`);
          }
          return false;
        }
      }, 10_000, "first fake provider side effect");
    } catch (error) {
      const operationState = await pool.query<{ status: string; attempts: number; last_error_code: string | null }>(
        "SELECT status, attempts, last_error_code FROM provider_operations WHERE operation_id = $1",
        [operationId],
      );
      throw new Error(`${error instanceof Error ? error.message : String(error)} Provider operation: ${JSON.stringify(operationState.rows[0] ?? null)}`);
    }
    const crashed = await firstExit;
    assert.equal(crashed.signal, "SIGKILL");

    const afterCrash = await pool.query<{ status: string; attempts: number }>(
      "SELECT status, attempts FROM provider_operations WHERE operation_id = $1",
      [operationId],
    );
    assert.equal(afterCrash.rows[0]?.status, "processing");
    assert.equal(afterCrash.rows[0]?.attempts, 1);

    await pool.query(
      "UPDATE provider_operations SET locked_until = clock_timestamp() - INTERVAL '1 second' WHERE operation_id = $1",
      [operationId],
    );

    const secondWorkerOutput: string[] = [];
    secondWorker = spawn(process.execPath, [workerEntry], {
      cwd: process.cwd(),
      env: {
        ...workerEnvironment,
        FAKE_PROVIDER_CRASH_AFTER_SIDE_EFFECT: "false",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    secondWorker.stdout?.on("data", chunk => secondWorkerOutput.push(String(chunk)));
    secondWorker.stderr?.on("data", chunk => secondWorkerOutput.push(String(chunk)));
    const secondExit = waitForExit(secondWorker);
    await waitFor(async () => {
      const result = await pool.query<{ status: string; attempts: number; provider_confirmation_status: string; provider_confirmation_id: string }>(
        "SELECT status, attempts, provider_confirmation_status, provider_confirmation_id FROM provider_operations WHERE operation_id = $1",
        [operationId],
      );
      return result.rows[0]?.status === "completed" && result.rows[0]?.attempts === 2 &&
        result.rows[0]?.provider_confirmation_status === "terminated" &&
        result.rows[0]?.provider_confirmation_id === "fake-provider:" + operationId;
    }, 10_000, "recovered operation completion");

    const calls = (await readFile(callLogPath, "utf8")).trim().split("\n");
    assert.deepEqual(calls, ["executed", "reconciled"]);

    secondWorker.kill("SIGTERM");
    const stopped = await secondExit;
    assert.equal(stopped.code, 0);
    assert.equal(stopped.signal, null);
  } finally {
    if (firstWorker && firstWorker.exitCode === null && firstWorker.signalCode === null) firstWorker.kill("SIGKILL");
    if (secondWorker && secondWorker.exitCode === null && secondWorker.signalCode === null) secondWorker.kill("SIGKILL");
    if (serverIds.length) {
      await pool.query("DELETE FROM provider_operations WHERE server_instance_id = ANY($1::uuid[])", [serverIds]).catch(() => undefined);
      await pool.query("DELETE FROM server_instances WHERE server_instance_id = ANY($1::uuid[])", [serverIds]).catch(() => undefined);
    }
    await pool.end();
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
