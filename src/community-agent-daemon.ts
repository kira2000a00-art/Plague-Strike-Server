import { CommunityAgentCommandJournal } from "./community-agent-command-journal.js";
import { CommunityAgentCommandProcessor } from "./community-agent-command-processor.js";
import { CommunityAgentHttpClient } from "./community-agent-http-client.js";
import {
  loadCommunityAgentRuntimeConfig,
  type CommunityAgentRuntimeEnvironment,
} from "./community-agent-runtime-config.js";
import { CommunityAgentRuntimeLoop } from "./community-agent-runtime-loop.js";
import {
  SystemdCommunityServerSupervisor,
  type SystemdCommandExecutor,
} from "./community-agent-systemd-supervisor.js";

export interface CommunityAgentDaemonOptions {
  environment?: CommunityAgentRuntimeEnvironment;
  journalDirectory?: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  systemdExecutor?: SystemdCommandExecutor;
  onError?(loop: "heartbeat" | "command", code: string): void;
}

const DEFAULT_JOURNAL_DIRECTORY = "/var/lib/psz-community-agent/commands";

/**
 * Compose the tested protocol, journal, processor and systemd adapter into the
 * daemon runtime. OS signal handlers are installed by the executable entrypoint.
 */
export async function runCommunityAgentDaemon(options: CommunityAgentDaemonOptions = {}): Promise<void> {
  const config = await loadCommunityAgentRuntimeConfig(options.environment);
  const journal = new CommunityAgentCommandJournal(options.journalDirectory ?? DEFAULT_JOURNAL_DIRECTORY);
  await journal.initialize();

  const client = new CommunityAgentHttpClient({
    apiOrigin: config.apiOrigin,
    agentCredential: config.agentCredential,
    processGeneration: config.processGeneration,
    fetcher: options.fetcher,
  });
  const supervisor = new SystemdCommunityServerSupervisor({
    unitName: config.serverUnitName,
    executor: options.systemdExecutor,
  });
  const processor = new CommunityAgentCommandProcessor({ journal, client, supervisor });
  const runtime = new CommunityAgentRuntimeLoop({
    client,
    processor,
    async getHeartbeatSnapshot() {
      const status = await supervisor.status();
      return {
        agentVersion: config.agentVersion,
        serverProcessState: status.state,
      };
    },
    onError: options.onError,
  });

  const signal = options.signal ?? new AbortController().signal;
  await runtime.run(signal);
}
