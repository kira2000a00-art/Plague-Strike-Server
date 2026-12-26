# Community Agent HTTPS protocol client

Status: reusable protocol client with mocked-fetch tests; not a running Linux daemon.

## Implemented

- `src/community-agent-http-client.ts` implements the existing protocol v1 routes:
  - heartbeat;
  - bounded long poll (0–25 seconds);
  - command acknowledgement;
  - command result reporting.
- The client requires an exact HTTPS origin, an Agent bearer credential and a UUID process generation.
- Bearer credentials are sent only in the Authorization header. The client does not log or persist credentials.
- Poll timeout defaults to 35 seconds, exceeding the server's maximum 25-second wait. Request timeout defaults to five seconds and is configurable within bounded limits.
- Heartbeat sequence numbers increase for every attempt, including attempts whose response is lost. Gaps are allowed by the backend; this avoids retrying a sequence that may already have committed.
- Poll responses are limited to zero or one command. Unsupported operations, malformed identifiers, invalid timestamps and invalid protocol fields are rejected.
- HTTP errors expose only a bounded server error code and status, not request credentials or response internals.
- The client rejects overlapping poll requests and overlapping heartbeat requests within one instance. Retries/backoff are deliberately owned by the daemon loop, not hidden inside this transport client.

## Required integration order

1. Load the bearer credential from a systemd credential file, not an environment variable containing the secret.
2. Generate a new process-generation UUID at daemon startup.
3. Start heartbeat and poll loops with one poll outstanding per credential.
4. For a received command, persist it with `CommunityAgentCommandJournal.recordReceived()` before sending ACK.
5. Retry ACK/result reports after transient failures; do not re-execute a command merely because a result response was lost.
6. Use the journal's restart-recovery state to reconcile interrupted process operations.

## Limits

- No systemd process supervisor or allowlisted command execution is included.
- No credential file loader, credential rotation, installation unit, or live Linux integration is included.
- The client does not provide a distributed server-side poll lease; the daemon must maintain one outstanding poll per credential.
- This is not production-ready until integrated with the durable journal and systemd supervisor and exercised on a disposable Linux host.
