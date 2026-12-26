import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCommunityAgentDaemon } from "./community-agent-daemon.js";

async function main(): Promise<void> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await runCommunityAgentDaemon({
      signal: controller.signal,
      onError(loop, code) {
        process.stderr.write("[psz-community-agent] " + loop + " " + code + "\\n");
      },
    });
  } catch (error) {
    const candidate = error instanceof Error ? error.message : "";
    const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(candidate) ? candidate : "AGENT_STARTUP_FAILED";
    process.stderr.write("[psz-community-agent] " + code + "\n");
    process.exitCode = 1;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  void main();
}
