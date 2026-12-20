# Plague-Strike-Zombie Windows Community Agent

Windows x64 implementation in Go 1.23. The Agent runs under the Windows Service Control Manager, authenticates to the existing HTTPS Community Agent API, sends heartbeats, polls lifecycle commands, persists command progress, and controls one fixed Dedicated Server Windows service.

## Security and scope

- HTTPS only, TLS 1.2 minimum, redirects disabled, 10-second request timeout, response bodies capped at 1 MiB.
- Backend input cannot choose a Windows service name, executable path, or arbitrary command line.
- Only the fixed service `PlagueStrikeDedicatedServer` is targeted through the absolute Windows system `sc.exe`.
- Supports start, stop, restart, and status refresh with empty parameters.
- Waits up to 60 seconds for start/stop transitions before reporting success; restart waits for stop completion before starting again.
- Process generation rotates when the Dedicated Server process ID or process creation timestamp changes, fencing stale lifecycle commands across restarts even if Windows reuses a PID while the Agent is offline.
- State journal is capped at 500 completed command IDs; command phase is persisted before execution. The Agent persists local phase `executing`, reports that boundary to Backend, and invokes SCM only after Backend acknowledges it. If the report response is lost, SCM is not invoked; after restart the Agent reports `execution_indeterminate` and does not replay. An `execution_indeterminate` command retains the Backend lifecycle lock; a new lifecycle command cannot be issued until a supported reconciliation workflow exists. Backend state conflicts retain the local pending record; there is not yet a supported operator reconciliation utility. Do not delete `state.json` to clear a blocked command because that also removes the durable deduplication journal.
- If the Dedicated Server process generation changes while a command is in local phase `received` or `accepted`, the Agent releases that pre-execution command locally without marking it complete; Backend can reclaim its `delivered` or `accepted` record for the new generation. If the local phase is `running`, the Agent reports `expired` against the original delivery generation before releasing it. This is safe for this Windows protocol because the Agent durably writes `executing` before requesting Backend acknowledgement of that boundary, and it performs no SCM mutation until that acknowledgement succeeds. Backend accepts this explicit expiry only for the exact command and delivery generation; it does not redeliver a Backend `running` command, preserving compatibility with Agents where `running` may already include a side effect. Expired Backend `running` and `executing` commands otherwise become retained `execution_indeterminate`. Commands in local phase `executing` remain indeterminate and are never replayed. Commands that expire before the local `executing` boundary report `expired` to Backend without SCM mutation.
- Start/stop operations are not reported as successful until SCM reaches the requested terminal state. If a transition times out or its post-command state cannot be inspected, the Agent reports `execution_indeterminate`; it does not replay the command, and the server operator must inspect the service before retrying.
- The Agent runs as the low-privilege `NT AUTHORITY\LocalService` account but uses its own unrestricted service SID (`NT SERVICE\psz-community-agent`) for resource ACLs. The protected config parent grants that service SID read/execute; the config file grants it read only; the separate protected `State` directory grants it full control; the protected install directory and binary grant it read/execute. Other LocalService services do not receive these per-service SID grants.
- No ARM64 target.

## Important Windows service permission requirement

The Agent service is configured to run as `NT AUTHORITY\LocalService` and uses a dedicated service SID for file and SCM permissions. Windows service security descriptors must permit the Agent-specific SID `NT SERVICE\psz-community-agent` to query, start, and stop the Dedicated Server service. The installer enables the Agent's unrestricted service SID but deliberately does **not** modify the Dedicated Server service's security descriptor. Microsoft documents that a service SID type change takes effect after the system is started again; therefore reboot Windows after installation before starting the Agent or applying the target-service DACL. Then an administrator must first preview and review the narrowly scoped DACL update, then explicitly apply it from an elevated PowerShell session:

```powershell
.\scripts\grant-dedicated-server-access.ps1
.\scripts\grant-dedicated-server-access.ps1 -Apply
```

The helper adds only `SERVICE_QUERY_STATUS`, `SERVICE_START`, and `SERVICE_STOP` (0x0034) to the Agent-specific SID, preserves the existing descriptor, rejects a NULL DACL when adding rights, known blocking deny ACEs, broad shared-identity control ACEs, generic allow ACEs, and inherited/callback/unsupported Agent SID ACEs, and verifies the resulting descriptor. During revocation, a NULL DACL causes the helper to abort without changing the descriptor; uninstall therefore stops and preserves the Agent service files and data. It does not grant `SERVICE_CHANGE_CONFIG`, `DELETE`, `WRITE_DAC`, or `WRITE_OWNER`. Stop the Agent service before running the helper; it refuses to change the target DACL while the Agent is active. Review the target host's full service DACL and operational policy before using `-Apply`. During uninstall, the uninstaller stops the Agent and invokes the helper with `-Revoke -Apply` before deleting the service, removing only the Agent SID's query/start/stop rights. If revocation cannot be verified, uninstall aborts and preserves the service files and data. The Agent remains demand-start. **Do not start it on a real host yet:** the helper verifies only the Dedicated Server service-object DACL, not the separate game-process-object ACL. Starting the Agent before the future Dedicated Server launcher grants and verifies `PROCESS_QUERY_LIMITED_INFORMATION` (0x1000) for the Agent service SID will cause process identity inspection to fail closed. The process-object ACL integration is not implemented; this remains a deployment blocker. Do not run the Agent as LocalSystem as a shortcut.

The service name `PlagueStrikeDedicatedServer` is the current fixed integration identifier and must match the eventual Windows Dedicated Server service registration. The Windows Dedicated Server package has not yet been implemented or end-to-end tested.

The Agent currently obtains the target PID from `QueryServiceStatusEx` for `PlagueStrikeDedicatedServer`, then reads its creation timestamp through `OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION)` and `GetProcessTimes`. **The SCM-reported PID must be the actual UE Dedicated Server process.** If the Windows service is only a wrapper/launcher that starts UE as a child, this implementation observes the wrapper, not the game process; do not deploy that topology without a separately authenticated local process-identity channel and corresponding Agent changes. During the native SCM identity check, the Agent keeps the process handle open across the second service-status query and verifies that the same process object is still active; this prevents a PID-reuse race from pairing an old process timestamp with a replacement process. This requires a separate ACE on the game process object; granting `SERVICE_QUERY_STATUS`, `SERVICE_START`, and `SERVICE_STOP` on the SCM service object does **not** grant process-query access. The service logon account alone is not proof that this right is available. The eventual Windows Dedicated Server launcher must grant the Agent service SID `PROCESS_QUERY_LIMITED_INFORMATION` (0x1000) on the game process when it creates that process, or the design must use another authoritative process-generation source. This process-object ACL integration has not yet been implemented or runtime-tested and remains a production blocker. The current service-DACL helper does not modify process-object security. Microsoft documents that `OpenProcess` checks the process security descriptor: https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-openprocess.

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
.\scripts\install.ps1 -ConfigPath C:\Secure\psz-agent-config.json
```

4. Review and apply the target **service-object** DACL for the Agent-specific service SID using `scripts\grant-dedicated-server-access.ps1` and its `-Apply` switch. This grants only SCM query/start/stop rights. **Do not start `psz-community-agent` on a real host yet.** The separate process-object ACL granting `PROCESS_QUERY_LIMITED_INFORMATION` (0x1000) is not implemented; the future Dedicated Server launcher must grant and verify it before the Agent can run.

The installer refuses to overwrite an existing Agent service or data directory and requires the target Dedicated Server service to exist. On setup failure it attempts to delete only the service and directories created by that run; if SCM deletion remains pending, it preserves the files rather than removing a possibly referenced binary. This rollback path has CI syntax coverage only and still needs a real Windows runtime test. Uninstall with `scripts\uninstall.ps1`; it stops the Agent, revokes its SCM lifecycle ACE through `grant-dedicated-server-access.ps1 -Revoke -Apply`, then waits for SCM to release the service before deleting binaries. If revocation or deletion cannot be verified, it preserves the service files and data. Persistent data is preserved unless `-RemoveData` is supplied. If the Agent service was removed outside this uninstaller, it warns that the Dedicated Server DACL must be reviewed for an orphaned service SID ACE.

## Process identity architecture contract

The required service topology, process-object ACL boundary, wrapper/child-process restriction, and release gates are specified in [`docs/architecture/056-windows-dedicated-server-process-identity.md`](../../docs/architecture/056-windows-dedicated-server-process-identity.md). The contract is not evidence that a UE Dedicated Server Windows service or process ACL integration exists; both remain unimplemented and require Windows runtime verification.

## Not production-certified

No real Windows VPS, Windows Dedicated Server, Backend enrollment, service DACL, installer rollback runtime, or end-to-end lifecycle test has been performed. Do not issue production credentials or expose this Agent publicly until those checks pass.