# Community Agent systemd process supervisor adapter

Status: narrow, tested systemd command adapter; not an installed Agent daemon or host privilege configuration.

## Implemented

- `src/community-agent-systemd-supervisor.ts` maps only:
  - `server.start` to `systemctl start`;
  - `server.stop` to `systemctl stop`;
  - `server.restart` to `systemctl restart`;
  - `server.status.refresh` to a read-only `systemctl show`.
- The systemd unit name is fixed trusted installation configuration. It is never read from the HTTP command or command parameters.
- The adapter invokes `/usr/bin/systemctl` with an argv array and `shell: false`. It does not construct shell commands or accept arbitrary executable arguments from a command.
- Mutating operations use `--no-ask-password`, a bounded timeout (default 60 seconds; maximum 180 seconds), and serialize state-changing operations within one supervisor instance.
- Status reads only LoadState, ActiveState, SubState, MainPID and ExecMainStatus. Missing/masked units and malformed output fail closed.
- Error messages are bounded stable codes; stderr and process output are not copied into API results or logs by this module.

## Required deployment integration

- Provision the dedicated server unit independently and pass its exact unit name into the supervisor from root-owned configuration.
- The Agent service account must receive narrowly scoped authorization to control only its configured dedicated-server unit. This module does not install a sudoers rule, Polkit rule, root helper or privileged service. Do not grant unrestricted sudo or a wildcard systemctl rule.
- The unit must be a dedicated server instance, not the API, database, Redis, SSH or Agent service.
- Keep the Agent journal persistent and single-writer. Persist `running` before invoking this adapter; after an Agent restart, reconcile actual systemd state before deciding whether to retry or report the command.
- Run one command at a time through the journal + supervisor. The in-memory lock is a second guard, not a replacement for the journal or single-daemon service management.

## Limits

- No Linux host integration has been run yet. The Oracle test VM has not been modified.
- No systemd unit, user, group, sudoers/Polkit policy, installation script or credential file is created here.
- The adapter does not guarantee exactly-once effects. A host/Agent crash after systemd accepts a restart but before the journal records completion still requires reconciliation.
- This is not production-ready until the narrow privilege model is reviewed and tested on a disposable Linux host.
