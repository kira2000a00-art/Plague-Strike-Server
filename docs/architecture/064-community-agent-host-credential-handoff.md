# Community Agent host credential handoff

Status: implementation draft. The utility is not yet validated on a live Linux host and must not be treated as a production enrollment or recovery procedure until the checks below pass on a disposable host.

## Scope

This handoff replaces the Agent bearer-token source file consumed by the psz-community-agent.service unit through:

    LoadCredential=COMMUNITY_AGENT_TOKEN:/etc/plague-strike/credentials/COMMUNITY_AGENT_TOKEN

It does not change the Community Server process, its dedicated-server credential, the backend database, or any remote host. It must be run by an operator on the Agent host after the backend has issued a replacement token through the owner-authorized one-time pairing flow.

## Utility behavior

scripts/rotate-community-agent-credential.py:

1. Accepts the new token only from stdin; the token is not an argument and is never printed.
2. Requires root and an existing root-owned credential file with no group/other permissions. This intentionally refuses initial enrollment; it is rotation-only.
3. Checks that the exact requested systemd unit is a valid .service name and that its effective LoadCredential property contains the exact credential name and source path.
4. Writes a temporary file in the credential directory, sets owner root:root and mode 0400, writes all bytes, calls fsync, atomically renames it over the source, and fsyncs the directory.
5. Restarts only the exact unit passed with --unit, then checks that it is active.
6. If restart or activation fails, atomically restores the previous credential from memory and attempts to restart the same unit again. It reports rollback failure without exposing either token.

The helper does not invoke a shell, interpolate command strings, accept token data in command-line arguments, or write a backup copy of the secret.

## Operator preconditions

- Confirm the target is the Agent host, not the Community Server host.
- Confirm the Agent is installed as psz-community-agent.service and that its effective LoadCredential source matches the fixed path above.
- Obtain the replacement token from the HTTPS enrollment response using an enrollment client that can pipe the token directly to the helper. Do not paste it into chat, a terminal command, shell variable, ticket, log, or file.
- Ensure the current credential file exists and is root-owned with mode 0400; the parent directory must be root-owned and not group/world writable.
- Confirm the backend has committed the rotation before replacing the local credential. The old credential is revoked by the server-side transaction once rotation succeeds; if local handoff fails, the restored old token will no longer authenticate. In that case, perform another owner-authorized rotation and retry with the newly issued token.

## Invocation shape

After a trusted enrollment client has been configured to write only the replacement token bytes to stdout, pipe that stdout directly to the helper. The exact unit must be supplied explicitly:

```sh
trusted-enrollment-client --emit-token-only | sudo -n python3 /opt/plague-strike-agent/current/ops/scripts/rotate-community-agent-credential.py --unit psz-community-agent.service
```

The placeholder trusted-enrollment-client is not included in this repository. Do not substitute a command that prints the full enrollment response or writes the token to shell history/logs. The pipeline must not use tee, tracing, shell debugging, or verbose HTTP output.

A successful exit confirms only that systemd reports the Agent unit active after restart. It does not prove that the Agent heartbeat was accepted by the backend. Verify a fresh authenticated heartbeat and successful poll through backend operational telemetry before declaring rotation complete.

## Failure and recovery

- If preflight fails, no credential replacement is performed.
- If replacement succeeds but restart/activation fails, the helper restores the previous local bytes and attempts to restart the same unit.
- Because the backend rotation already invalidates the old token, restoring the previous bytes is only a local rollback; it cannot restore backend authentication. The next recovery action is a new owner-authorized rotation, followed by another secure handoff.
- If the helper reports that rollback restart also failed, inspect the Agent unit with normal systemd diagnostics. Do not print or copy credential contents while debugging.
- Never run the helper against a production host until the failure-injection matrix and disposable-host validation have passed.

## Required validation before production use

- Unit tests for malformed input, symlink refusal, ownership/mode checks, atomic replacement, fsync/rename behavior, and rollback.
- Disposable Linux integration tests for successful rotation, restart failure, inactive-after-restart, interrupted process, and systemd credential reload behavior.
- Confirm the backend accepts the new token and rejects the old token; confirm heartbeat and command polling recover.
- Confirm the exact installed Agent unit and its effective credential property. No wildcard unit names are permitted.

No live host has been changed by this PR. The Oracle test VM must remain untouched unless the owner separately authorizes a test.