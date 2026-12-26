# Community Agent daemon entry point and systemd unit

Status: daemon composition and a hardened unit template are present; host authorization and live deployment remain incomplete.

## Implemented

- `src/community-agent-daemon.ts` composes the runtime configuration loader, durable journal, HTTPS client, systemd supervisor, command processor and independent heartbeat/command loops.
- `src/community-agent-daemon-main.ts` registers SIGTERM/SIGINT handlers, aborts the runtime loops, awaits shutdown, and emits only a sanitized startup error code.
- `ops/systemd/psz-community-agent.service` runs as the dedicated unprivileged `psz-agent` account, loads the bearer token through `LoadCredential=`, stores journal state under systemd `StateDirectory=`, and applies filesystem/kernel/network hardening.
- `ops/systemd/community-agent.env.example` contains only non-secret API origin, Agent version and fixed server unit settings.
- CI verifies the unit syntax and referenced paths with `systemd-analyze verify`.

## Required operator setup

1. Create the unprivileged `psz-agent` account and install the Agent release under `/opt/plague-strike-agent/current`.
2. Install `community-agent.env.example` as `/etc/plague-strike/community-agent.env` and replace the placeholder API origin with the real HTTPS API origin.
3. Provision the Agent bearer token as `/etc/plague-strike/credentials/COMMUNITY_AGENT_TOKEN` with restrictive root ownership and permissions. The service reads it only through systemd credentials.
4. Set `PSZ_COMMUNITY_SERVER_UNIT` to the exact dedicated-server unit managed by this Agent.
5. Copy `ops/polkit/50-psz-community-agent.rules.example` to `/etc/polkit-1/rules.d/50-psz-community-agent.rules`. Replace the example unit name with the exact value of `PSZ_COMMUNITY_SERVER_UNIT`. The rule authorizes only `start`, `stop` and `restart` for that exact unit and only for the `psz-agent` account. Never use a wildcard, grant unrestricted sudo, or permit management of the API/Redis/PostgreSQL/SSH/Agent units.
6. Review the service sandbox and unit authorization on a disposable Linux host before enabling it.

The journal path is `/var/lib/psz-community-agent/commands`; systemd creates the state directory and the journal enforces mode `0700`.

## Limits and release blockers

- The Agent has not been installed or run on the Oracle test VM or any other live host.
- The dedicated-server systemd unit is not provisioned by this change. The Polkit rule is an operator-applied example and must be edited to the exact unit name before installation.
- The process supervisor has only mocked-executor tests; actual permissions, D-Bus/Polkit behavior, systemd output and restart lifecycle require host integration tests.
- Agent credential enrollment, secure rotation and revocation workflows remain separate work.
- No production readiness, at-least-once end-to-end delivery, or external side-effect exactly-once guarantee is claimed. The local journal and retry processor reduce loss/duplicate risk but require real Linux integration and failure-injection testing.
- No merge, deployment, Oracle VM modification or paid resource creation is included.

## Standalone release package

- Run `npm ci`, then `npm run package:community-agent`.
- The script builds TypeScript and creates `artifacts/psz-community-agent-0.1.0.tar.gz` plus a SHA-256 file. Generated artifacts are ignored by Git.
- The archive contains only the daemon's JavaScript modules, a minimal ESM `package.json`, the systemd unit, non-secret environment example, Polkit example and this README. It does not contain `node_modules`, API credentials, pairing codes or database secrets.
- The package script checks every included JavaScript file with Node and rejects runtime imports of backend-only `pg`/`jose` dependencies. The daemon uses Node.js 22 and Node built-ins; no npm runtime dependency installation is required on the host.
- On a host, verify the archive with `sha256sum --check`, extract it into a versioned release directory under `/opt/plague-strike-agent/releases/`, then point `/opt/plague-strike-agent/current` at that release. Keep the release directory root-owned and non-writable by `psz-agent`.
- Install the packaged service file under `/etc/systemd/system/`, configure the non-secret environment file and token credential, edit/install the exact-unit Polkit rule, then run `systemctl daemon-reload` and enable the service only after reviewing all settings.

The archive is a build artifact, not a deployment. This repository has not copied it to the Oracle test VM or started the service there.
