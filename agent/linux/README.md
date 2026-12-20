# Plague-Strike-Zombie Linux Community Agent

Linux VPS implementation in Go 1.23. It authenticates to the Community Agent HTTPS API, reports the state of one fixed systemd Dedicated Server unit, polls commands, and reports command transitions.

## Scope and safeguards

- Linux/systemd only; Windows is a later target.
- HTTPS only, TLS 1.2 minimum, redirects disabled, response bodies capped at 1 MiB.
- Agent credential is read from a regular file owned by the Agent service account with exact mode 0600.
- Heartbeat sequence, systemd invocation mapping, process generation, the active command phase and a bounded 500-command completion journal are atomically persisted with mode 0600. A command is journaled before acknowledgement; interrupted execution is reported as failed rather than blindly re-executed.
- Controls one configured systemd unit using narrowly scoped sudoers rules. No shell, command, executable path or unit name is accepted from Backend.
- Supports start, stop, restart and status refresh only; command parameters must be empty. server.update is not supported.

## Build and test

Requires Go 1.23+ on Linux:

```sh
go test ./...
go vet ./...
go build -trimpath -ldflags='-s -w' -o psz-community-agent ./cmd/psz-agent
```

## Installation

1. Copy `config.example.json` to a temporary file outside the repository. Replace the placeholder with the one-time enrollment credential and protect the file with mode 0600. Do not commit the populated config.
2. Build and install with the guarded installer:

```sh
go build -trimpath -ldflags='-s -w' -o psz-community-agent ./cmd/psz-agent
sudo bash scripts/install.sh /path/to/config.json
```

The installer refuses to overwrite existing Agent files, requires the fixed Dedicated Server unit to exist, creates the unprivileged service account, installs the config as mode 0600, validates the config as the Agent user, validates sudoers and systemd, then enables the Agent service. If installation fails, it removes the files it installed.

For manual installation:

1. Create an unprivileged `psz-agent` account. Install the binary root-owned at `/usr/local/bin/psz-community-agent`, mode 0755.
2. Install `sudoers/psz-community-agent` as `/etc/sudoers.d/psz-community-agent`, root-owned mode 0440; validate with `visudo -cf`.
3. Create `/etc/psz-community-agent/config.json`, owned by `psz-agent:psz-agent`, mode 0600, using `config.example.json` as the template.
4. Install `systemd/psz-community-agent.service` into `/etc/systemd/system/`; run `systemctl daemon-reload` and `systemctl enable --now psz-community-agent.service`.
5. Verify with `systemctl status psz-community-agent.service` and `journalctl -u psz-community-agent.service`.

To uninstall without deleting credentials or state: run `sudo systemctl disable --now psz-community-agent.service`, then remove `/etc/systemd/system/psz-community-agent.service`, `/etc/sudoers.d/psz-community-agent`, and `/usr/local/bin/psz-community-agent`, followed by `sudo systemctl daemon-reload`. Remove `/etc/psz-community-agent` and `/var/lib/psz-community-agent` separately only when you intentionally want to delete credentials and local state.

Enroll through the authenticated owner pairing flow; the credential is returned once. Never commit the real config or token. Keep the Agent binary, sudoers file and unit file root-owned and non-writable by `psz-agent`.

## Explicit limitations

This is an initial implementation, not a production-certified installer. It does not implement signed server updates, arbitrary configuration editing, Steam/Valve server queries, public listing metadata, firewall changes or Windows support. The completed-command journal is bounded to 500 IDs. If the Agent crashes after entering the execution phase, or a systemd lifecycle command returns an ambiguous error, it reports `execution_indeterminate` and does not repeat a potentially non-idempotent operation. The Backend retains the lifecycle lock until an owner inspects and reconciles the server before issuing another command. End-to-end testing against the deployed Backend and a real Linux VPS remains required before public use.
