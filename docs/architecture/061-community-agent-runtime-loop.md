# Community Agent runtime loop

Status: tested heartbeat and command loops; not an installed daemon entry point.

## Implemented

- `src/community-agent-runtime-loop.ts` runs independent heartbeat and command-poll loops under one caller-provided AbortSignal.
- Heartbeat scheduling follows the server-provided `nextHeartbeatSeconds` interval.
- Command polling uses the configured wait from 0 to 25 seconds. The HTTP client independently prevents overlapping polls.
- Before each poll, the command loop calls processor recovery so pending ACKs, interrupted commands and terminal result reports are handled before new work is requested.
- Network/host failures use bounded exponential backoff. Heartbeat and command loops back off independently.
- Shutdown is cooperative through AbortSignal; waits are cancelled immediately. In-flight HTTP calls are bounded by the HTTP client's request/poll timeout.
- No secrets are logged and this module does not own process signal handlers.

## Outer daemon responsibilities

- Load configuration with `loadCommunityAgentRuntimeConfig()`.
- Construct one `CommunityAgentHttpClient`, `CommunityAgentCommandJournal`, `SystemdCommunityServerSupervisor`, `CommunityAgentCommandProcessor` and runtime loop.
- Initialize the journal before starting the runtime loop.
- Supply a heartbeat snapshot callback that reads verified local server state and uses the configured Agent version.
- Convert SIGTERM/SIGINT into an AbortController abort in the entry point, then await loop shutdown.
- Configure the systemd service with the persistent journal path and least-privilege authorization for only the dedicated-server unit.

## Limits

- This is the loop primitive only. It does not create a `main()`, register OS signal handlers, load systemd credentials, install a service unit, or configure journald logging.
- It does not perform live HTTP or systemd integration tests. Tests use mocked network/supervisor boundaries.
- A heartbeat snapshot callback failure prevents that heartbeat and is retried with backoff; it does not stop command polling.
- This is not production-ready until assembled into the daemon entry point and exercised on a disposable Linux host.
