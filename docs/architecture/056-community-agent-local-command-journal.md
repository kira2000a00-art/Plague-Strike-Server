# Community Agent local command journal

Status: reusable local persistence module; not a Linux Agent daemon or process supervisor.

## Implemented

- `src/community-agent-command-journal.ts` stores one JSON record per command ID.
- The journal directory is created with mode `0700`; it must be owned by the Agent user and must not be a symlink.
- Command records are created with mode `0600`. Reads reject symlinks, non-regular files, unsafe permissions, malformed JSON and command-ID mismatches.
- Updates use a temporary file in the same directory, fsync the file, atomically rename it over the command record, then fsync the directory.
- Duplicate delivery of the same command ID and identical payload returns the existing journal record. Reuse of a command ID with a different payload is rejected.
- The state machine is monotonic: `received -> accepted -> running -> succeeded|failed`. Rejected commands are terminal. An accepted or running operation can be moved to `reconciliation_required`.
- On process restart, records left in `running` are automatically changed to `reconciliation_required`; the pre-execution systemd state and MainPID checkpoint are retained when supplied.
- Successful/failed results remain in `listPendingReports()` until the backend confirms the result report and the Agent calls `markReported()`. A lost result HTTP response is retried by reporting the same command ID/result again. Unreported terminal records are not pruned; reported records and rejected commands are pruned after the configured retention period.
- Terminal records (`succeeded`, `failed`, `rejected`) are pruned after the configured retention period (default seven days; bounded from one minute to 90 days). Unfinished records are never pruned automatically. The Agent must inspect the actual systemd/process state before deciding the final result; it must not blindly execute the operation again.
- `listUnfinished()` returns received, accepted, running and reconciliation-required records. A received record means the command was durably recorded but the acknowledgement may not have reached the backend; retry the acknowledgement before polling for more work.

## Required Agent execution order

1. Receive a command from the authenticated HTTPS poll endpoint.
2. Validate its protocol fields and operation allowlist.
3. Call `recordReceived()` and wait for the durable write to finish.
4. Send the backend acknowledgement. If the HTTP response is lost, retain the `received` record and retry the same ACK after restart or reconnect.
5. After the backend confirms acceptance, call `markAccepted()`.
6. Call `markRunning()` and wait for its fsync before invoking the local process supervisor.
7. Persist the final result with `markCompleted()` before retrying the backend result report until acknowledged.

If the process restarts while a command is running, startup recovery marks it `reconciliation_required`. The Agent must reconcile the actual server state and report a safe final outcome. It must not replay a non-idempotent operation merely because the result report was not observed.

## Limits

- The journal is single-writer and single-process. The Linux service manager must ensure only one Agent process uses a journal directory at a time. Cross-process file locking is not implemented.
- Atomic file replacement and fsync protect against ordinary process/host interruption, but do not provide exactly-once external side effects. A crash after an OS operation but before recording its result still requires state reconciliation using the saved baseline and actual systemd state.
- This module does not read credentials, make HTTP requests, execute systemctl, rotate credentials, or install a systemd unit.
- The Agent must use a private persistent path such as `/var/lib/psz-community-agent/commands`, not `/tmp`.
- Never store bearer credentials in command journal records, command parameters, or diagnostic messages.

The module is groundwork for the Linux Community Agent. It is not production-ready until integrated with the HTTP client and allowlisted systemd supervisor and tested on a disposable Linux host.
