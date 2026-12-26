# AGENTS.md — Linux Community VPS Agent

This file applies to `agent/linux/` and its descendants. The repository-root `AGENTS.md` also applies. This document adds Linux Agent-specific rules and does not replace the Backend's shared security, database, API, or change-management requirements.

## Component identity and scope

This directory contains the Linux implementation of the Plague-Strike-Zombie Community VPS Agent.

- Language: Go 1.23 (see `go.mod`).
- Runtime target: Linux hosts using systemd.
- Service identity: unprivileged `psz-agent` account.
- Managed workload: exactly one fixed systemd Dedicated Server unit, `psz-dedicated-server.service`.
- This is a Community Server control-plane component. It is not the official matchmaking fleet manager.
- Windows is a separate target and must not be implied by this implementation.

The Agent is separate from the browser-based Server Manager. The Manager creates an owner-authorized one-time pairing challenge; the Linux Agent redeems it directly with the Backend. The browser must never receive the Agent's long-lived credential.

## Source layout

- `cmd/psz-agent/` — CLI entry point, enrollment and configuration-check commands, terminal input.
- `internal/agent/` — configuration validation, enrollment, HTTPS client, heartbeat/poll loop, command lifecycle, durable state and fixed systemd controller.
- `scripts/install.sh` — guarded Linux installation and rollback.
- `scripts/account-guard.sh` — service-account policy validation.
- `scripts/directory-guard.sh` — ownership/mode validation for service directories.
- `scripts/test-*.sh` — installer, rollback, account, directory and sudoers policy tests.
- `systemd/psz-community-agent.service` — hardened systemd unit.
- `sudoers/psz-community-agent` — narrowly scoped privileged systemctl allowlist.
- `config.example.json` — configuration shape only; never put a real credential here.
- `README.md` — build, enrollment, install, manual install and uninstall procedures.

Keep platform-specific code in this subtree. Do not move Linux host-management behavior into the Manager browser or general Backend request handlers.

## Trust and privilege boundaries

The Backend is authoritative for Agent identity, server ownership, command authorization, command state and audit ordering. The Agent is responsible for safe local execution and honest reporting.

- Authenticate only with the Agent credential issued by successful one-time enrollment.
- Resolve the server identity from the credential on the Backend; never accept a client-selected owner or server identity as authority.
- Never log, print, expose in errors, or commit pairing codes, Agent credentials, config contents, token digests, or authorization headers.
- Do not accept arbitrary shell commands, scripts, executable paths, systemd unit names, environment overrides, or filesystem paths from Backend commands.
- Do not add an inbound management listener. Agent communication is outbound HTTPS to the configured Backend origin.
- Never disable TLS certificate/hostname validation, permit insecure fallback, or follow redirects during enrollment or authenticated API calls.
- Bound request timeouts and response bodies. Reject malformed, oversized, unexpected, or unsupported protocol data.
- Treat Backend responses as untrusted input even after authentication.
- Do not claim that a command succeeded until the local operation and corresponding Backend result transition have been handled.

## Enrollment and credential handling

The `--enroll` flow redeems a short-lived, single-use `pszp_` pairing code directly with `POST /v1/community-agent/enroll`.

- Read the pairing code through hidden terminal input or protected stdin; never accept it as a command-line argument.
- Restore terminal settings on normal completion, input errors and handled termination signals.
- Preflight the output directory and destination before consuming the one-time code.
- Use HTTPS with TLS 1.2 minimum, redirects disabled, bounded response size and strict response validation.
- Validate protocol version, community server ID, credential ID and the `psza_` credential format.
- Write the long-lived credential only to a new protected config file with mode 0600; refuse overwrite and unsafe symlink/ownership/permission paths.
- Never print or return the long-lived credential. Report only non-secret enrollment metadata.
- Do not store enrollment material in shell history, process arguments, source control, logs, temporary world-readable files, or Manager browser storage.

Configuration must be validated before runtime. Preserve the exact HTTPS-origin constraint, fixed systemd unit/path policy, bounded heartbeat/poll intervals, regular-file check, ownership check and exact mode 0600.

## Local process control

The Agent may control only `psz-dedicated-server.service` using the fixed `/usr/bin/systemctl` and `/usr/bin/sudo` paths permitted by the checked-in sudoers policy.

Currently supported operations:
- `server.start`
- `server.stop`
- `server.restart`
- `server.status.refresh`

The Agent must reject unknown operations, non-empty or unsupported parameters, mismatched server identity, invalid protocol versions, expired commands, and invalid command IDs. Do not add `server.update` until signed artifact verification, rollback, authorization, audit and tests are implemented and reviewed.

Use argument arrays with `exec.CommandContext`; never invoke a shell. Do not allow Backend-controlled arguments to alter the executable, unit, working directory, environment, or privilege boundary.

The sudoers allowlist and Agent command validation must be updated together. Do not broaden sudoers to wildcard commands, arbitrary units, arbitrary systemctl verbs, or unrestricted root access.

## Durable command processing and recovery

Command delivery is at-least-once; a delivery lease is not exactly-once execution.

- Persist command identity and execution phase before acknowledging or starting an operation where required by the protocol.
- Deduplicate by stable `commandId` across retries and Agent restarts.
- Preserve process-generation fencing and heartbeat sequence monotonicity.
- Persist state atomically with restrictive permissions; retain crash-consistency checks.
- Do not blindly repeat an operation after a crash or ambiguous systemd outcome.
- If execution cannot be proven safe to replay, report an indeterminate outcome and require reconciliation rather than claiming success.
- Keep the completion journal bounded as currently specified; changing retention or state format requires explicit migration/compatibility handling.
- Treat Backend timestamps and command state as authoritative for ordering and audit; local timestamps are diagnostic only.

Do not weaken idempotency, persistence, generation checks, or failure handling to simplify the poll loop.

## Linux account, filesystem and systemd hardening

The installed service must run as `psz-agent:psz-agent`, without an interactive shell or password authentication.

- Require the expected locked account, primary group and absence of unexpected supplementary groups.
- Do not silently modify an existing account that violates policy; reject it and explain the failed precondition.
- Keep the binary, systemd unit and sudoers file root-owned and not writable by the Agent.
- Keep the Agent config mode 0600 and state directory mode 0700 with the expected owner/group.
- Reject symlinks and unsafe pre-existing files/directories. Do not silently repair ownership or permissions of existing paths.
- Preserve systemd sandboxing and the narrow `ReadWritePaths` exception.
- Validate sudoers with `visudo` and the unit with `systemd-analyze verify` before enabling the service.
- Installer rollback must remove only artifacts created by the current invocation. Never delete pre-existing user data or accounts.
- If stopping/disabling the service fails during rollback, preserve files and account needed for recovery and report incomplete rollback.

Do not add firewall, SSH, provider-credential, host-inventory, or unrelated host-management behavior without a separately reviewed requirement.

## Dedicated Server systemd preflight contract

The Agent installer must not grant its fixed sudoers permission to manage the Dedicated Server until the effective host unit has passed the fail-closed security preflight.

The preflight implementation is being developed separately in PR #159. Until that PR is integrated, do not describe the validator as present in this branch or assume the installer enforces these checks.

When integrating or modifying that implementation, preserve these requirements:

- Inspect the effective `psz-dedicated-server.service` and its drop-ins using machine-readable systemd properties. Use `systemctl show --all` so empty properties are included; reject incomplete or unparseable output.
- Require systemd 242 or newer. The policy requires `RestrictSUIDSGID=`, available since systemd 242.
- Require `User=psz-server` and `Group=psz-server`. The account must be non-root, non-login, separate from `psz-agent`, have no supplementary groups or extra primary-group members, and have no sudo privileges.
- Keep the unit fragment, drop-ins, command executables, referenced configuration files and EnvironmentFiles root-controlled, regular where applicable, non-symlink and not group/world-writable.
- Require absolute executable paths for every effective ExecCondition/ExecStart/ExecStartPre/ExecStartPost/ExecReload/ExecStop/ExecStopPost command. Reject privileged systemd command prefixes and `PermissionsStartOnly=yes`.
- Constrain WorkingDirectory and ReadWritePaths. Explicit writable server paths must be real directories owned by `psz-server:psz-server`; do not silently broaden writable paths.
- Reject implicit RuntimeDirectory/StateDirectory/CacheDirectory/LogsDirectory/ConfigurationDirectory grants and namespace/path remapping until their effects are explicitly reviewed.
- Preserve the required systemd sandboxing, restricted address families, empty capability sets, and restrictive umask.
- Keep the preflight read-only. It must reject a non-compliant host unit, not rewrite or repair it.
- Run the preflight before installation grants the Agent sudoers access. The isolated installer test bypass must remain gated by explicit test-only variables and must not be available to normal installation.

The validator's fixture tests and CI do not prove compatibility with an actual Dedicated Server unit. The repository may not contain the host's real unit or its installed paths. Before declaring host compatibility, inspect the actual unit and drop-ins on a disposable Linux host, run `systemd-analyze verify`, run the validator, and review the real executable/configuration path graph. The validator cannot prove safety of files opened dynamically by the game server after launch.

## Verification

Run from `agent/linux/`:

```bash
go test ./...
go vet ./...
go build -trimpath -ldflags='-s -w' -o psz-community-agent ./cmd/psz-agent
```

Run the repository's Linux Agent shell policy tests from this directory, including the available account, directory, installer rollback and sudoers checks:

```bash
bash scripts/test-account-guard.sh
bash scripts/test-directory-guard.sh
bash scripts/test-install-rollback.sh
bash scripts/test-install-late-rollback.sh
bash scripts/test-sudoers-policy.sh
```

Use the exact commands defined by the current scripts and CI workflow if they change. Do not claim a test passed unless its result is available for the exact commit. Unit tests and static checks do not prove a successful enrollment against a deployed Backend or compatibility with a real VPS.

## Changes requiring extra review

Treat the following as security-sensitive changes:
- Enrollment request/response, pairing-code parsing, credential issuance or config-file creation.
- TLS, HTTP redirects, timeouts, response limits or authentication headers.
- Command allowlist, systemd invocation, sudoers, service account or filesystem permissions.
- Durable state schema, command deduplication, crash recovery or process-generation handling.
- Heartbeat/poll cadence, retry/backoff and rate-limit behavior.
- Installer rollback, service enablement or uninstall behavior.

For these changes, inspect the corresponding Backend handler/protocol contract, update tests, preserve the least-privilege boundary, and document any compatibility impact. Do not change the Backend protocol based only on an Agent-side assumption.

## Current release limitations

The Linux Agent is an initial implementation, not production-certified. A passing CI run is not evidence of end-to-end deployed Backend integration, real-VPS installation coverage, load capacity, or production readiness.

Do not claim Windows support, signed update support, arbitrary configuration management, Steam/Valve query integration, public listing ownership, firewall management, or production VPS compatibility unless those features are separately implemented and verified.

Keep this document synchronized with actual code, tests, systemd/sudoers policy, installer behavior and the protocol specification. Prefer updating obsolete statements over accumulating contradictory guidance.
