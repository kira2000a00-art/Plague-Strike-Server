# Community Agent command processor

Status: journal-first command processor with restart reconciliation; not a continuously running daemon.

## Implemented

- `src/community-agent-command-processor.ts` coordinates the durable journal, HTTPS client and fixed-unit systemd supervisor.
- A newly polled command is durably written with `recordReceived()` before the Agent sends its ACK.
- If the ACK response is lost, the journal remains `received`; recovery retries the same ACK and does not execute the operation before ACK confirmation.
- The processor reports `running` to the backend before taking the systemd baseline or invoking a side effect. If this response is lost, the journal remains `accepted`; retrying the same running transition is safe.
- The systemd state and MainPID are persisted with `markRunning()` before execution.
- The final result is persisted locally before it is reported to the backend. A lost result response leaves the record in `listPendingReports()`; retries use the same command ID and result until the backend confirms accepted/duplicate.
- Startup recovery handles `received`, `accepted`, and `reconciliation_required` entries before new polling.
- Interrupted `start` and `stop` commands are considered reconciled only when the current state satisfies the requested target. An interrupted `restart` is considered successful only when the saved baseline showed a running process and the current MainPID is different. A running state by itself is not proof of a restart.
- If systemd status cannot be read, the record remains `reconciliation_required` and the daemon retries later; temporary host inspection failures are not converted into terminal command failures.
- If reconciliation can read state but cannot prove the operation outcome, the processor reports `operation_outcome_unknown` and does not replay the operation.

## Required daemon loop

1. Load runtime configuration and initialize the journal.
2. Call `processor.recover()` before polling for new commands.
3. Retry `processor.flushPendingReports()` after transient backend errors.
4. Heartbeat and poll using the HTTPS client; maintain one poll at a time per credential.
5. Pass each returned command to `processor.processDelivered()`.
6. Use bounded exponential backoff for network failures. Do not start another command while the previous command is awaiting ACK, execution or result reporting.

## Limits

- This processor is invoked by a future daemon loop; it does not own heartbeat scheduling, long-poll retries, signal handling, process lifecycle or logging.
- It assumes the journal was initialized, the HTTP client uses the current process generation, and the supervisor is configured for one trusted dedicated-server unit.
- No live systemd/HTTP integration has been run. Tests use a real temporary journal and mocked HTTP/systemd boundaries.
- It does not provide exactly-once side effects. It provides durable local deduplication, retryable ACK/result reporting and conservative recovery without blind restart replay.
- This is not production-ready until the daemon loop and least-privilege systemd authorization are implemented and tested on a disposable Linux host.
