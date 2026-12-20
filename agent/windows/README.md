# Plague-Strike-Zombie Windows Community Agent

Windows x64 implementation in Go 1.23. The Agent runs under the Windows Service Control Manager, authenticates to the existing HTTPS Community Agent API, sends heartbeats, polls lifecycle commands, persists command progress, and controls one fixed Dedicated Server Windows service.

## Security and scope

- HTTPS only, TLS 1.2 minimum, redirects disabled, 10-second request timeout, response bodies capped at 1 MiB.
- Backend input cannot choose a Windows service name, executable path, or arbitrary command line.
- Only the fixed service `PlagueStrikeDedicatedServer` is targeted through the absolute Windows system `sc.exe`.
- Supports start, stop, restart, and status refresh with empty parameters.
- Waits up to 60 seconds for start/stop transitions before reporting success; restart waits for stop completion before starting again.
- Process generation rotates when the Dedicated Server process ID or process creation timestamp changes, fencing stale lifecycle commands across restarts even if Windows reuses a PID while the Agent is offline.
- State journal is capped at 500 completed command IDs; command phase is persisted before execution. If the Agent restarts after persisting phase `executing`, it reports `execution_indeterminate` and does not replay the operation. The server operator must inspect the Dedicated Server before issuing a new lifecycle command.
- The installer keeps the config in a protected parent directory where LocalService has read/execute only; the config file itself grants LocalService read only. A separate protected `State` subdirectory grants LocalService full control for its journal. LocalService cannot create, replace, or delete the config through parent-directory permissions; the binary is read/execute-only for the service identity.
- No ARM64 target.

## Important Windows service permission requirement

The Agent service is configured to run as LocalService. Windows service security descriptors must permit LocalService to query, start, and stop the Dedicated Server service. This installer deliberately does **not** modify the Dedicated Server service's security descriptor. Therefore installation does not start the Agent automatically. Before enabling it, an administrator must apply and review an explicit least-privilege service DACL for the target service. Do not run the Agent as LocalSystem as a shortcut.

The service name `PlagueStrikeDedicatedServer` is the current fixed integration identifier and must match the eventual Windows Dedicated Server service registration. The Windows Dedicated Server package has not yet been implemented or end-to-end tested.

## Build and test

```powershell
go mod tidy
go test ./...
go vet ./...
go build -trimpath -ldflags="-s -w" -o psz-community-agent.exe ./cmd/psz-agent
```

## Install

1. Build the executable.
2. Copy `config.example.json` outside the repository and replace the placeholder credential with a real one-time enrollment credential. Never commit it.
3. Run from elevated PowerShell:

```powershell
.\\scripts\\install.ps1 -ConfigPath C:\\Secure\\psz-agent-config.json
```

4. Review and apply the target service DACL for LocalService. Then start and verify `psz-community-agent` manually.

The installer refuses to overwrite an existing Agent service or data directory and requires the target Dedicated Server service to exist. On setup failure it attempts to delete only the service and directories created by that run; if SCM deletion remains pending, it preserves the files rather than removing a possibly referenced binary. This rollback path has CI syntax coverage only and still needs a real Windows runtime test. Uninstall with `scripts\\uninstall.ps1`; it waits for SCM to release the service before deleting binaries and preserves files if deletion is still pending. Persistent data is preserved unless `-RemoveData` is supplied.

## Not production-certified

No real Windows VPS, Windows Dedicated Server, Backend enrollment, service DACL, installer rollback runtime, or end-to-end lifecycle test has been performed. Do not issue production credentials or expose this Agent publicly until those checks pass.
