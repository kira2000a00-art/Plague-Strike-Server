# Dedicated Server lifecycle agent

## Status

This is a backend-side process integration library with deterministic tests. It is not a UE 5.8 plugin, a Linux Dedicated Server executable, a hosting-provider adapter, or proof of a live server connection.

The host process must explicitly construct and run the agent. The repository does not start it automatically. One agent instance is intended to run one loop for the full lifetime of its process generation; a concurrent second `run()` call is rejected. If the loop must be restarted after it stops, the same instance may be run again. Do not create multiple agent instances for the same process generation, because heartbeat sequence state is held in memory. A process restart must use the orchestrator's credential-rotation/bootstrap flow and a new process generation.

## Contract

`createDedicatedServerLifecycleAgent` accepts:

- Exact HTTPS API origin.
- The provisioned heartbeat bearer token and current process credential.
- Current process generation.
- A trusted snapshot callback supplied by the Dedicated Server host for its local state and connected-player count.
- Optional health callbacks and timing/fetch adapters for integration and tests.

The agent sends:

- `POST /internal/servers/heartbeat` every 20 seconds by default.
- `POST /internal/matches/lifecycle` with `started`, `renew`, and `completed` events when requested by the host, plus a rolling `renew` while a match is active.

Each HTTP request has a five-second default timeout. The heartbeat sequence increases per process. The match lifecycle sequence starts at zero for each match and advances only after the backend accepts the event. If the response is lost after a transaction commits, retrying the same lifecycle sequence lets the backend return its idempotent result.

The first match-start request is refused locally until a heartbeat has been accepted within the configured control-plane silence window. Freshness is measured from the last accepted heartbeat specifically; successful match-start/completion requests do not refresh that timestamp. Match start/completion calls and periodic renewals are serialized to prevent sequence races.

## Watchdog behavior

- The agent records the last fully accepted control-plane cycle. During a match, a cycle is not healthy unless both heartbeat and lease renewal are accepted.
- After 60 seconds without a fully accepted cycle by default, it invokes `onControlPlaneLost` once. The host must use this callback to stop accepting new player admissions and surface a health alarm; the agent does not terminate the match or silently kick existing players.
- A subsequent fully accepted cycle invokes `onControlPlaneRestored`.
- Timing is bounded: heartbeat interval 1–60 seconds, request timeout 250 ms–15 seconds, and maximum control-plane silence 90 seconds. The silence threshold must exceed the heartbeat interval and at least twice the request timeout. This leaves margin before the backend's 120-second allocation lease expires.

## Security and trust boundaries

- Credentials are sent only over HTTPS to the exact configured origin.
- Tokens are not logged or persisted by this module.
- The snapshot callback must read authoritative local Dedicated Server state. It must not accept player-count or match-state claims from game clients.
- The agent does not create or rotate process credentials. A restart must use the orchestrator's credential-rotation/bootstrap flow and the resulting new process generation.
- An unavailable control plane never causes the agent to fabricate a successful heartbeat or lease renewal.

## Required next integration

When the Linux UE 5.8 Dedicated Server target exists, implement a small host adapter that supplies the real server state, starts the agent during process bootstrap, calls `startMatch` only after the authoritative match begins, calls `completeMatch` after the server finalizes its outcome, and handles watchdog callbacks. Then run a real process test against PostgreSQL 19, including API outage, process restart/credential rotation, lease expiry, and recovery.

Until those tests are performed, this work is marked **implemented and CI-verified as a reusable backend library**, not live-tested or integrated into UE.
