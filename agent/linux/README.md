# Plague-Strike-Zombie Linux Community Agent

Linux VPS implementation in Go 1.23. It authenticates to the Community Agent HTTPS API, reports the state of one fixed systemd Dedicated Server unit, polls commands, and reports command transitions.

## Scope and safeguards

- Linux/systemd only; Windows is a separate target.
- HTTPS only, TLS 1.2 minimum, redirects disabled, response bodies capped at 1 MiB.
- Agent credential is read from a regular config file owned by the Agent service account with exact mode 0600.
- Heartbeat sequence, systemd invocation mapping, process generation, the active command phase and a bounded 500-command completion journal are atomically persisted with mode 0600. A command is journaled before acknowledgement; interrupted execution is reported as indeterminate rather than blindly re-executed.
- Controls one fixed systemd unit using narrowly scoped sudoers rules. No shell, command, executable path or unit name is accepted from Backend.
- Supports start, stop, restart and status refresh only; command parameters must be empty. `server.update` is not supported.
- The one-time `pszp_` pairing code is redeemed directly by the Agent. The long-lived `psza_` credential is written only to a new mode-0600 config file and is never printed.

## Build and test

Requires Go 1.23+ and systemd 242 or newer on Linux. The installer validates the effective unit through `systemctl show --all`; the minimum systemd version is part of the Agent host contract.

```sh
go test ./...
go vet ./...
go build -trimpath -ldflags='-s -w' -o psz-community-agent ./cmd/psz-agent
```

## Enrollment and installation

The owner first creates a temporary pairing code in the authenticated Server Manager. The code is single-use and expires according to the Backend pairing lifetime. Do not put it in shell history or pass it as a command-line argument.

Before installing the Agent, provision the Dedicated Server identity separately and configure the existing `psz-dedicated-server.service` to use it. The security preflight requires a non-root `psz-server:psz-server` account with `/usr/sbin/nologin`, no supplementary groups, no additional members in its primary group, no sudoers grants, and a distinct UID/GID from `psz-agent`. Create it only if it does not already exist:

```sh
sudo groupadd --system psz-server
sudo useradd --system --gid psz-server --no-create-home --shell /usr/sbin/nologin psz-server
sudo passwd --lock psz-server
```

If the account or group already exists, inspect it rather than recreating or silently changing it. Server data directories declared in `ReadWritePaths=` must be owned by `psz-server:psz-server`; unit files, drop-ins, executable files, config files and EnvironmentFiles must remain root-controlled. The validator rejects unsupported namespace remapping and root-execution command prefixes, including `PermissionsStartOnly=yes`.

Build the Agent from `agent/linux`:

```sh
go build -trimpath -ldflags='-s -w' -o psz-community-agent ./cmd/psz-agent
```

Redeem the code. Run as root so the protected staging config is owned by root. On an interactive terminal, the pairing code is read with terminal echo disabled and the original terminal mode is restored after input or on SIGINT/SIGTERM. When stdin is redirected, the command reads the code from stdin without changing terminal settings. Paste the pairing code only after the prompt:

```sh
sudo ./psz-community-agent \
  --enroll \
  --api-base-url https://BACKEND_HTTPS_ORIGIN \
  --output-config /root/psz-agent-bootstrap/config.json
```

The command:
- sends only `{ "protocolVersion": "1", "pairingCode": "pszp_…" }` to `POST /v1/community-agent/enroll`;
- uses HTTPS, TLS 1.2 minimum, disables redirects and bounds the response body;
- validates the returned server ID, credential ID, protocol version and `psza_` credential;
- refuses to overwrite an existing output file;
- creates a mode-0600 config file in a directory owned by the invoking user and not group/world writable;
- does not print or return the long-lived credential;
- never echoes an interactively entered pairing code to the terminal.

Install using the generated config:

```sh
sudo bash scripts/install.sh /root/psz-agent-bootstrap/config.json
```

The installer refuses to overwrite existing Agent files, requires the fixed Dedicated Server unit to exist, runs `scripts/validate-dedicated-server-unit.py` against the effective systemd properties and drop-ins, and rejects any unit that is not root-controlled and hardened for the dedicated `psz-server` account. The validator checks the dedicated server account and its lack of sudo rights, command executables, existing configuration-file arguments, EnvironmentFiles, WorkingDirectory and ReadWritePaths for ownership and write boundaries; it rejects symlinks, setuid/setgid files, root-execution command prefixes, unsupported namespace remapping and non-empty capability sets. It validates the `psz-agent` account (primary group, supplementary groups, `/usr/sbin/nologin` shell and locked password), creates the unprivileged service account when absent, installs the config as mode 0600, validates the config as the Agent user, validates sudoers and systemd, then enables the Agent service. If installation fails, it removes the files it installed. An existing account that does not meet the account policy is rejected; the installer does not silently change an existing account. The unit validator is a fail-closed preflight, not proof of the security of a running VPS or of files dynamically opened by the game server after launch. Re-run it after any unit, drop-in, executable, environment or configuration change. The isolated installer test mode can skip this preflight only when its explicit test-only skip variable is set; this option is unavailable outside the temporary test root.

After successful installation, remove the root-only staging config if it is no longer needed. Do not share it or store it in the repository.

### Manual installation

If installing without `scripts/install.sh`, create the service account with the same security policy before installing files. Run as root:

```sh
groupadd --system psz-agent
useradd --system --gid psz-agent --no-create-home --shell /usr/sbin/nologin psz-agent
passwd --lock psz-agent
```

If the group or account already exists, do not recreate or silently modify it. Verify the existing account before proceeding:

```sh
getent passwd psz-agent
id psz-agent
passwd -S psz-agent
```

The passwd entry must end with `/usr/sbin/nologin`; `id` must show `psz-agent` as the primary and only supplementary group; `passwd -S` must report status `L` (locked). Stop if any check fails. Do not unlock the password or assign an interactive shell.

Then:

1. Install the binary root-owned at `/usr/local/bin/psz-community-agent`, mode 0755.
2. Install `sudoers/psz-community-agent` as `/etc/sudoers.d/psz-community-agent`, root-owned mode 0440; validate with `visudo -cf /etc/sudoers.d/psz-community-agent`.
3. Create `/etc/psz-community-agent` owned by root, mode 0755, and `/var/lib/psz-community-agent` owned by `psz-agent:psz-agent`, mode 0700.
4. Copy the generated config to `/etc/psz-community-agent/config.json`, owned by `psz-agent:psz-agent`, mode 0600.
5. Install `systemd/psz-community-agent.service` into `/etc/systemd/system/`; run `systemd-analyze verify /etc/systemd/system/psz-community-agent.service`, then `systemctl daemon-reload` and `systemctl enable --now psz-community-agent.service`.
6. Verify with `systemctl status psz-community-agent.service` and `journalctl -u psz-community-agent.service`.

To uninstall without deleting credentials or state: run `sudo systemctl disable --now psz-community-agent.service`, then remove `/etc/systemd/system/psz-community-agent.service`, `/etc/sudoers.d/psz-community-agent`, and `/usr/local/bin/psz-community-agent`, followed by `sudo systemctl daemon-reload`. Remove `/etc/psz-community-agent` and `/var/lib/psz-community-agent` separately only when you intentionally want to delete credentials and local state.

Keep the Agent binary, sudoers file and unit file root-owned and non-writable by `psz-agent`.

## Explicit limitations

This is an initial implementation, not a production-certified installer. It does not implement signed server updates, arbitrary configuration editing, Steam/Valve server queries, public listing metadata, firewall changes or Windows support. The completed-command journal is bounded to 500 IDs. If the Agent crashes after entering the execution phase, it reports `execution_indeterminate` and does not repeat a potentially non-idempotent operation. An owner must inspect the server before issuing another command. End-to-end testing against the deployed Backend and a real Linux VPS remains required before public use.
