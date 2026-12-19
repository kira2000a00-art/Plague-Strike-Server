# Plague-Strike-Zombie Windows Agent — SCM foundation

This directory starts the Windows x64 Agent as a separate Go module. The first isolated component is a Windows Service Control Manager adapter for one fixed service name: `PlagueStrikeDedicatedServer`.

## Current scope

- Queries the fixed Dedicated Server Windows service through `sc.exe`.
- Supports fixed-target start and stop operations.
- Rejects non-absolute or non-`sc.exe` executable paths.
- Does not accept service names, executable paths, or command arguments from Backend input.
- Unit tests use an injected runner and do not require a live Windows service.

## Not yet implemented

This is not a complete Windows Agent. Backend HTTPS protocol, heartbeat and command journal, Windows service hosting for the Agent itself, protected credential storage, installer, and end-to-end Windows CI remain outstanding. Do not deploy this component or issue credentials to it.

## Test

```powershell
go test ./...
go vet ./...
go build ./...
```
