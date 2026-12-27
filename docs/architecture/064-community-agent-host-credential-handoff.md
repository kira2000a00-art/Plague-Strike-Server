# Community Agent host credential handoff

Status: implementation draft. CI runs the disposable integration harness on a GitHub-hosted Ubuntu VM with a real systemd system manager. This validates the helper's systemd credential reload, successful rotation, failed-start rollback, and recovery against synthetic credentials. It does not validate backend authentication or the Oracle test VM.

## Scope

This handoff replaces the Agent bearer-token source file consumed by the psz-community-agent.service unit through:

    LoadCredential=COMMUNITY_AGENT_TOKEN:/etc/plague-strike/credentials/COMMUNITY_AGENT_TOKEN

It does not change the Community Server process, its dedicated-server credential, the backend database, or any remote host. It must be run by an operator on the Agent host after the backend has issued a replacement token through the owner-authorized one-time pairing flow.

## Enrollment client behavior

scripts/enroll-community-agent.py:

1. Reads the API origin from PSZ_COMMUNITY_AGENT_API_ORIGIN or --api-origin and accepts only an HTTPS origin (no URL credentials, path, query, or fragment).
2. Prompts for the one-time owner-issued pairing code using getpass, so terminal input is not echoed.
3. Sends POST /v1/community-agent/enroll with protocolVersion "1" and pairingCode. It uses the platform TLS trust store, does not follow redirects, limits the response body, requires HTTP 201 and Cache-Control: no-store, and validates the exact response schema and token format.
4. Passes the bearer token only through the child process stdin pipe to the local replacement helper. It does not print the token, place it in argv, or write it to disk.
5. Requires root because the helper must atomically replace a root-owned credential file and restart the exact Agent unit. The parent process allows up to 240 seconds for the helper's bounded systemd restart, health check, and rollback attempts.

The client is rotation-only because the helper intentionally requires an existing credential file. It does not create a first-time installation or pairing challenge; an owner must first create a targeted credential-rotation challenge for the existing Community Server through the authenticated owner API.

## Utility behavior

scripts/rotate-community-agent-credential.py:

1. Accepts the new token only from stdin; the token is not an argument and is never printed.
2. Requires root and an existing root-owned credential file with no group/other permissions. This intentionally refuses initial enrollment; it is rotation-only.
3. Checks that the exact requested systemd unit is a valid .service name and that its effective LoadCredential configuration contains the exact credential name and source path. If systemd redacts the property in `systemctl show`, the helper inspects the merged unit configuration from `systemctl cat` and honors empty list resets.
4. Acquires an exclusive `flock` lock on the persistent root-owned `.COMMUNITY_AGENT_TOKEN.lock` file. Concurrent helper invocations serialize before reading or changing the credential.
5. While holding the lock, removes only stale temporary files matching the exact `mkstemp` name pattern, and only after validating that each candidate is a regular file owned by the effective user, has no group/other permissions, and is no larger than 4096 bytes. Symlinks, unexpected names, permissive files, and non-regular files are left untouched.
6. Writes a temporary file in the credential directory, sets owner root:root and mode 0400, writes all bytes, calls fsync, atomically renames it over the source, and fsyncs the directory.
7. Restarts only the exact unit passed with --unit, then requires it to remain active for a two-second stabilization window; an immediate process exit is treated as activation failure.
8. If restart or activation fails, atomically restores the previous credential from memory and attempts to restart the same unit again. Rollback is also checked through the stabilization window, and failure is reported without exposing either token.

The helper does not invoke a shell, interpolate command strings, accept token data in command-line arguments, or write a backup copy of the secret.

The helper retains the lock file permanently; do not remove it while a handoff may be running. Cleanup is fail-closed: unexpected names, symlinks, non-regular files, files with group/other permissions, and files larger than 4096 bytes are not removed, and a cleanup error aborts the handoff.

## Operator preconditions

- Confirm the target is the Agent host, not the Community Server host.
- Confirm the Agent is installed as psz-community-agent.service and that its effective LoadCredential source matches the fixed path above.
- Create an owner-authorized credential-rotation pairing challenge for the existing Community Server. Keep the one-time pairing code available; do not paste it into chat, a shell command, ticket, log, or file.
- Ensure the current credential file exists and is root-owned with mode 0400; the parent directory must be root-owned and not group/world writable.
- Confirm the backend has committed the rotation before replacing the local credential. The old credential is revoked by the server-side transaction once rotation succeeds; if local handoff fails, the restored old token will no longer authenticate. In that case, perform another owner-authorized rotation and retry with the newly issued token.

## Invocation shape

Run the enrollment client from an interactive terminal on the Agent host. It prompts for the pairing code without echoing it. The API origin is not secret and may be supplied on the command line:

```sh
sudo -n python3 /opt/plague-strike-agent/current/ops/scripts/enroll-community-agent.py --api-origin https://api.example.com --unit psz-community-agent.service
```

The API origin must be the actual HTTPS origin of the backend. The client posts to /v1/community-agent/enroll and pipes the token directly to the replacement helper. Do not enable shell tracing or wrap the client in verbose command logging.

A successful exit confirms only that systemd reports the Agent unit active after restart. It does not prove that the Agent heartbeat was accepted by the backend. Verify a fresh authenticated heartbeat and successful poll through backend operational telemetry before declaring rotation complete.

## Failure and recovery

- If preflight fails, no credential replacement is performed.
- If replacement succeeds but restart/activation fails, the helper restores the previous local bytes and attempts to restart the same unit.
- Because the backend rotation already invalidates the old token, restoring the previous bytes is only a local rollback; it cannot restore backend authentication. The next recovery action is a new owner-authorized rotation, followed by another secure handoff.
- If the helper reports that rollback restart also failed, inspect the Agent unit with normal systemd diagnostics. Do not print or copy credential contents while debugging.
- Never run the helper against a production host until the failure-injection matrix and disposable-host validation have passed.

## Disposable systemd integration harness

scripts/test-community-agent-systemd-integration.sh exercises the real systemd manager and the real helper without contacting the backend. CI executes it on a disposable GitHub-hosted Ubuntu 26.04 VM (systemd 259). The standalone Agent release package includes this harness at `ops/scripts/test-community-agent-systemd-integration.sh` alongside the credential helper, so the test can also be run from an unpacked release package. It uses synthetic credentials and temporary fixture units. It verifies:

- systemd loads the configured source through LoadCredential;
- successful replacement restarts the fixture and the process confirms the loaded credential digest;
- a deliberately failing fixture unit forces restart failure; the helper restores the previous credential bytes and reports that the failure fixture could not be recovered;
- the original fixture can still be restarted with the restored credential.

This harness is destructive within its explicitly isolated paths. Run it only inside a disposable Linux VM with a working systemd system manager. Before running it, create the explicit opt-in marker:

```sh
printf '%s\\n' 'PLAGUE_STRIKE_ZOMBIE_DISPOSABLE_VM=YES' | sudo tee /etc/psz-community-agent-integration-test >/dev/null
sudo chmod 0600 /etc/psz-community-agent-integration-test
sudo bash scripts/test-community-agent-systemd-integration.sh
```

The harness refuses to run unless the marker is present, the process is root, systemd is reachable, and its fixture unit is neither loaded nor installed and its fixed credential source path is unused. Cleanup stops/removes the fixture unit only after this run creates it; it removes the synthetic credential and persistent lock file only when this run created the credential directory. Pre-existing directories and their contents are preserved. It does not create or use a backend pairing code. It writes only synthetic token values. Run only on a newly provisioned test VM; do not run on a production host or on the Oracle test VM without separate authorization.

## Required validation before production use

- CI unit tests cover exact unit/source validation, private atomic replacement, zero/partial writes, interruption cleanup, abrupt-process-exit boundaries, exclusive lock behavior, stale-temp cleanup allowlisting and symlink/permissive-file rejection, rename failure, directory fsync failure, restart rollback, systemctl timeout handling, HTTPS-origin validation, response no-store/schema validation, and malformed enrollment status.
- The disposable systemd harness passed in CI run #52029221204 on a GitHub-hosted Ubuntu 26.04 VM with systemd 259. The Oracle test VM runs Ubuntu 24.04.5 and remains untested; do not install or run the Agent there without separate authorization. The harness does not test backend authentication or true power-loss durability.
- `src/community-agent-http-postgres.integration.test.ts` exercises the real HTTP handler and Agent HTTP client against PostgreSQL 19: initial owner pairing/enrollment, heartbeat, owner command creation, poll, ACK, running/succeeded result, duplicate handling, owner-authorized credential rotation, old-token invalidation, new-token authentication, and heartbeat from a fresh process generation after the systemd restart., and verifies the database invariants after rotation: exactly one active credential, two total credential records, a new process generation with reset heartbeat sequence, and the owner-attributed `agent.credential_rotated` audit event. This is an isolated integration test, not a live deployed-backend smoke test.
- Confirm the backend accepts the new token and rejects the old token; confirm heartbeat and command polling recover.
- Confirm the exact installed Agent unit and its effective credential property. No wildcard unit names are permitted.

No live host has been changed by this PR. The Oracle test VM must remain untouched unless the owner separately authorizes a test.