# Community Agent Idempotency and Uncertain-Outcome Recovery Audit

**Status:** Source-level audit; design findings only.  
**Audited ref:** `fix/community-agent-owner-api`.  
**Primary sources:** `src/postgres-community-agent-store.ts`, `src/community-agent-http-handler.ts`, `src/community-server-owner-http-handler.ts`.  
**Tests:** `src/postgres-community-agent-owner.test.ts`.  
**Execution boundary:** No tests, database operations, migrations, or runtime changes were performed for this audit.

## 1. Executive result

The current branch has durable idempotency records for enrollment and credential rotation, and command creation uses a per-server idempotency key stored on the command row. ACK and result requests use the stable command ID and recognize selected repeated state transitions.

These mechanisms are not equivalent:
- Enrollment has an explicit lost-COMMIT-acknowledgement integration test.
- Rotation and owner command creation have same-key replay tests, but the inspected test does not simulate a lost COMMIT acknowledgement for either operation.
- ACK/result replay is state-based, not request-fingerprint-based. A repeated state can return `duplicate` even if optional result metadata differs.
- Poll delivery has no current-branch lease or replay response. If the poll transaction commits but its HTTP response is lost, the command remains `delivered`; another poll selects only `queued` commands and does not return that already-delivered command.
- The Agent process, durable command journal, and executor are not implemented in the audited Backend. A process restart between receiving a command and executing/reporting it therefore has no end-to-end recovery guarantee.

## 2. Operation-by-operation findings

| Operation | Durable idempotency/recovery evidence | Lost-response behavior and boundary |
|---|---|---|
| Enrollment | `community_agent_enrollment_requests` binds UUID key, challenge/code digest, token digest, server ID and credential ID; unique/immutable records. | Same key + same code/token returns original IDs. Same key with changed code/token conflicts. A consumed code with a new key cannot enroll again. The test simulates the database COMMIT succeeding while its acknowledgement is lost, then verifies replay recovers the original IDs. Agent must persist token and exact retry tuple before first send; Backend stores only digests and cannot return plaintext token. |
| Heartbeat | Sequence number and process generation are persisted on server/generation rows. | Repeating the same sequence in the same generation is rejected as stale sequence, not replayed as the original successful response. It is a monotonic update protocol, not response-idempotency. |
| Poll/delivery | Command status and `delivered_process_generation` are persisted. Current branch has no delivery lease/attempt counter/redelivery query. | After a successful DB commit and lost HTTP response, the command is already `delivered`; subsequent poll reads only `queued` rows. No response-replay or redelivery path was found in the current branch. This can leave the Agent unable to know whether it received the command. |
| ACK | Stable `commandId`; accepted/rejected state is persisted. Same target state returns `duplicate`. | Repeating the same ACK after commit can return duplicate while command/generation/credential checks still pass. The code does not compare a persisted request fingerprint or original reasonCode; a repeat with a different reasonCode can still be treated as duplicate. No lost-COMMIT-acknowledgement test was found. |
| Result | Stable `commandId`; running/succeeded/failed state is persisted. Repeating the same state returns `duplicate`. | A repeat of the same state can return duplicate without comparing resultCode or safeMessage. Different terminal state conflicts. No lost-COMMIT-acknowledgement test was found. Handler accepts startedAt/completedAt but the Store input does not persist or forward them. |
| Owner command creation | Per-server idempotency key is stored on `community_server_commands`; server row lock serializes lookup/insert. | Same key + same operation/parameters returns original command ID; changed operation/parameters conflicts. This can recover a committed insert after response loss, provided the caller retries the same key and payload. Existing test covers replay/conflict, but not lost COMMIT acknowledgement. Rate limiting runs before the Store idempotency lookup, so a retry can receive 429 before reaching the replay path. |
| Credential rotation | `community_agent_credential_rotation_requests` stores server + key + credential ID + token digest; server lock serializes rotation. | Same key + same token returns existing credential ID while still active; changed token conflicts; a subsequently revoked credential returns superseded. Caller must retain the same plaintext token and key locally because Backend stores only its digest. Existing test covers replay/conflict/superseded, but not lost COMMIT acknowledgement. Rate limiting occurs before Store replay lookup. |
| Credential revoke | Revocation is a transactional state change; repeated revoke returns already_revoked. | A lost response can be reconciled by repeating the revoke and observing already_revoked, but the second response does not reproduce the original cancelled-command count. No explicit request key or immutable operation-result record exists. |

## 3. COMMIT outcome is inherently uncertain to the caller

The Store uses explicit PostgreSQL transactions. If the database commits and the connection drops before the client receives the COMMIT acknowledgement, the application may receive an error even though the transaction committed. A catch block's attempted ROLLBACK cannot prove that the earlier COMMIT did not happen.

The enrollment test deliberately models this boundary: its wrapper executes the real COMMIT and then throws a simulated lost-acknowledgement error. The subsequent same-key retry finds the committed immutable enrollment row and recovers the original identities.

This is the right recovery pattern for operations with durable idempotency records. It does not establish that every operation has the same coverage.

## 4. Agent restart and command execution uncertainty

The current poll transaction commits `queued → delivered` before the HTTP response is returned. If the Agent process receives the command and crashes:
- before writing a durable local journal;
- after journaling but before execution;
- during execution; or
- after the side effect but before reporting a result,

the Backend cannot infer which point was reached.

The current branch has no local Agent journal/executor and no current-branch poll lease/redelivery mechanism. The old feature branch's lease implementation was separately audited; it is not present in this branch and is at-least-once delivery, not exactly-once execution.

Do not solve this by blindly requeueing delivered/accepted/running commands. A side effect may already have occurred. Recovery must distinguish:
- `not_started`: reliable evidence that execution never began;
- `execution_unknown`: delivery or execution may have occurred, but completion is unproven;
- confirmed terminal outcome: supported by a durable Agent journal/result protocol.

The Agent must persist a command journal keyed by `commandId` before execution, use operation-specific idempotent/reconciliation behavior, and recover journal entries after restart. Backend needs a protocol to reconcile the journal with current installation identity and child server scope. This must be designed against the approved one-Agent-installation-to-many-server topology, not the obsolete one-credential-per-server transport.

## 5. Required implementation decisions and tests

1. Preserve the existing enrollment recovery contract and ensure the future Agent durably stores its credential and retry tuple before network I/O.
2. Define a common idempotency contract for owner commands and credential rotation: key scope, request fingerprint/canonicalization, retention, replay response, and conflict behavior.
3. Decide whether rate limiting should exempt known exact replays or whether clients must treat 429 as retryable without changing the idempotency tuple. Do not bypass abuse controls without a policy.
4. For ACK/result, decide whether state-only duplicate detection is sufficient. If not, persist a canonical request digest and return conflict for a same-command replay with different payload.
5. Add lost-COMMIT-acknowledgement tests for owner command creation, credential rotation, ACK and result, using the same fault-injection technique as enrollment.
6. Add poll response-loss tests. Before lease/redelivery is implemented, document that delivered commands are not automatically replayed by current poll.
7. Implement the durable Agent command journal and crash-point tests: before journal fsync, after journal fsync/before execution, during execution, after side effect/before result, and after result commit/before HTTP response.
8. Define reconciliation for stale process generations and credential rotation/revocation. Never infer that a real process stopped merely because a command expired or was cancelled in Backend.
9. Ensure all recovery records and command results remain scoped to the authenticated Agent installation and explicit child `communityServerId` after the topology migration.

## 6. Test coverage observed

The inspected PostgreSQL integration test:
- covers enrollment same-key replay, changed-code/token conflict, consumed-code replay with a different key, concurrent same-key enrollment, and a simulated lost COMMIT acknowledgement followed by successful recovery;
- covers credential rotation same-key replay, changed-token conflict, and superseded replay after a later rotation;
- covers owner command creation returning queued and checks ownership isolation, but does not show a same-key owner-command replay/lost-COMMIT test in the inspected test body;
- includes selected revoke/rotate vs ACK/result races;
- does not show lost-COMMIT-acknowledgement fault injection for rotation, owner command creation, ACK, or result;
- does not exercise Agent local persistence or restart because the Agent supervisor/journal is not implemented in this repository.

This is a source inspection of the checked-out branch and test file, not a claim that tests were executed.

## 7. Evidence boundary

Reviewed transaction and handler paths: `redeemPairingChallenge`, `heartbeat`, `pollCommand`, `acknowledgeCommand`, `reportCommandResult`, `createOwnerCommand`, `rotateOwnedAgentCredential`, `revokeOwnedAgentCredential`, enrollment/Agent HTTP routes, and owner command/credential routes.

No runtime code, migration, schema, workflow, or database was changed. No local or CI tests were run. No live Agent process was available to verify crash recovery.
