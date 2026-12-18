# Community Agent Lifecycle State Machine & Cross-Entity Transition Safety Audit

**Audit:** 101  
**Branch:** fix/community-agent-owner-api  
**Status:** source-backed lifecycle/state-transition review; implementation gaps and acceptance criteria.  
**Related audits:** 092–096, 098, 100.  
**Scope:** installation, child server, credential, process generation, pairing challenge, enrollment, command, revoke, rotation, recovery and detach/transfer lifecycle consistency.

> Source review only. No database was queried, no test/build/typecheck/CI was run, and no runtime race or fault-injection test was performed. Test cases mentioned below are source-defined unless explicitly stated otherwise.

## 1. Executive summary

Current v1 has implemented lifecycle behavior for a **single child server identity**:
- pairing challenges can be created, consumed, revoked/expired and redeemed;
- enrollment atomically creates one child server and one credential;
- credentials can be rotated or revoked by the authenticated owner;
- process generations are tracked per child and stale generations are fenced;
- commands move through a guarded lifecycle and are cancelled when the child credential changes;
- selected lifecycle actions have idempotency records and append-only audit evidence.

However, the approved target architecture is **one VPS Agent installation managing N independent child game-server instances**. The reviewed v1 schema and handlers do not contain a parent Installation entity or installation-level lifecycle routes. Therefore the full lifecycle across Installation → Child Server → Credential → Process → Command is not implemented and cannot yet be transactionally guaranteed.

**Assessment: PARTIAL, with one concrete transaction defect requiring correction before relying on command expiry semantics.**

## 2. Current implementation map

Reviewed source/schema:
- `src/postgres-community-agent-store.ts`
- `src/community-agent-http-handler.ts`
- `src/community-server-owner-http-handler.ts`
- migrations 055, 056, 067, 068 and 069
- `src/postgres-community-agent-owner.test.ts`
- `src/community-agent-http-handler.test.ts`

Implemented v1 lifecycle entities:
- pairing challenge;
- child server row;
- child-scoped credential;
- child-scoped process-generation history;
- child-scoped command journal;
- child-scoped audit events;
- enrollment and credential-rotation idempotency records.

Not found in reviewed v1 schema/handlers:
- parent installation record and installation credential/key state;
- installation disable/revoke/rotate/recover endpoints;
- child attach/detach/transfer endpoints and durable attachment history;
- installation process generation/heartbeat;
- installation-level command or operation journal;
- host replacement and clone-reset workflow.

## 3. Lifecycle state machines

### 3.1 Pairing challenge

Observed lifecycle fields include `consumed_at`, `revoked_at` and `expires_at`. Enrollment selects only a challenge that is unconsumed, unrevoked and not expired, locks it FOR UPDATE, then conditionally marks it consumed. A guarded row-count check rejects a lost lock/transition.

Required invariant:
- a challenge can produce at most one enrollment;
- consumed or revoked challenges never become redeemable again;
- expiry is evaluated against one authoritative clock;
- failed enrollment rolls back challenge consumption and all dependent rows;
- a retry after an uncertain commit resolves through the enrollment idempotency binding, not by consuming the challenge again.

Residual issue: challenge expiry is generated using application process time and checked during redemption with PostgreSQL `clock_timestamp()`. Clock skew can affect the boundary. Prefer DB-generated expiry or an explicitly bounded clock policy.

### 3.2 Enrollment

The enrollment transaction creates child server, credential, challenge consumption, immutable idempotency binding and audit event in one transaction. Existing idempotency retries distinguish same request, conflict and superseded credential.

The source test defines concurrent same-key retry, different-key challenge competition and simulated lost COMMIT acknowledgement recovery. This is valuable coverage, but this audit did not execute it.

V1 enrollment creates exactly one child server and binds the credential directly to that child. It does not enroll a parent installation that can subsequently attach additional children.

### 3.3 Credential lifecycle

Current owner routes expose child credential revoke and rotate. Both store operations lock the child server row first.

Rotation:
- checks the child owner and non-revoked state;
- checks prior rotation idempotency;
- revokes the previous credential;
- cancels active child commands;
- creates a replacement credential;
- inserts a rotation idempotency record and audit event;
- commits as one transaction.

Revocation:
- locks the owned child;
- revokes the active credential;
- cancels active commands;
- writes audit evidence when a credential was actually revoked;
- commits.

The partial unique index on active credentials provides a database backstop for at most one active credential per child.

Important: cancellation records delivered/accepted/running commands as execution-unknown. Credential revocation does not prove the remote process stopped.

### 3.4 Process generation

Heartbeat is child-scoped. It locks the child row, rechecks credential state, rejects a previously retired generation and stale sequence numbers, updates generation history and the current child snapshot in one transaction.

The generation fence protects against an older child Agent process continuing to mutate that child after a newer process generation is accepted.

There is no separate parent installation process generation in the reviewed model. Child process generation must remain independent for each child; installation identity/process lifecycle must be modelled separately rather than overloading the child generation.

### 3.5 Command lifecycle

Observed transitions:
- owner creates a queued command and audit event atomically;
- poll expires overdue queued commands, selects a queued command under row lock/SKIP LOCKED, binds it to the current process generation and marks it delivered;
- ACK changes delivered to accepted or rejected;
- result changes accepted to running, then accepted/running to succeeded or failed;
- credential change cancels queued/delivered/accepted/running commands and writes per-command audit events;
- command expiry is also attempted during ACK/result processing.

The schema constrains known status values and one active lifecycle command per child, but does not encode the complete legal transition graph as a database constraint. Application guards and tests must cover the complete matrix.

## 4. Critical finding: expiry mutation is rolled back on ACK/result conflict

**Severity: High — concrete transaction-flow defect in reviewed source.**

In both `acknowledgeCommand` and `reportCommandResult`, the transaction first updates an overdue delivered/accepted/running command to `expired`. The subsequent SELECT then observes the new `expired` status. The method does not accept that status as a valid ACK/result transition, so it executes ROLLBACK before returning conflict.

Consequently, the preceding expiry UPDATE is rolled back with the transaction. An overdue command can remain in its prior nonterminal state after an ACK/result attempt, despite the code having attempted to expire it.

This finding follows directly from the transaction ordering and explicit rollback branches in the reviewed methods. It was not runtime-reproduced in this audit.

Required correction design:
1. Decide whether expiry is a separate committed state transition or merely a validation result.
2. If expiry must persist, commit the expiry transition and its audit event before returning the conflict outcome, or use a transaction branch that commits the terminal expiry while refusing the requested ACK/result.
3. Ensure the expiry transition and audit record are atomic.
4. Define behavior for a command whose expiration races with ACK/result at the exact boundary using PostgreSQL time.
5. Add PostgreSQL integration tests asserting the final row remains `expired` after late ACK and late result attempts.
6. Verify the same behavior for queued expiry during poll, where the transaction currently commits normally even when no command is delivered.

Do not mark command expiry correct until the persisted final row and audit event are asserted.

## 5. Idempotency and duplicate transition semantics

The source returns `duplicate` when ACK observes that the stored status already equals the requested next status, and when result observes that stored status equals the requested result state.

The duplicate checks do not compare the newly supplied reason/result payload with the previously stored payload before returning duplicate. For example, a repeated ACK with the same accepted state but a different reason code can be reported as duplicate; a repeated terminal result with changed result code or safe message can likewise be treated as duplicate.

This may be an intentional “state-only idempotency” contract, but it is not equivalent to “same request replay.” The API contract must choose explicitly:
- **Exact replay:** persist a request fingerprint and return duplicate only if the payload matches; otherwise return conflict.
- **State-only replay:** document that the first payload wins and later payload differences are ignored, and test that behavior.

Recommended default for auditability: exact replay for ACK/result payloads, with a canonical request fingerprint or explicit stored-field comparison. Never overwrite the first committed terminal result on a retry.

Owner command idempotency currently compares operation and parameters for a given child/key. Credential rotation compares the token digest for a given child/key. Enrollment compares pairing-code and credential-token digests. Keep these idempotency scopes explicit and independent.

## 6. Cross-entity race matrix

The following races require deterministic PostgreSQL tests and final-state assertions:

| Concurrent operations | Required linearized outcome |
|---|---|
| Pairing redemption vs redemption with another key | exactly one enrollment consumes the challenge |
| Enrollment retry vs lost COMMIT response | retry resolves to the committed child/credential identity |
| Heartbeat vs credential revoke | either heartbeat commits before revoke, or it is rejected after revoke; no post-revoke state advance |
| Poll vs credential rotate/revoke | command delivery is serialized; no newly delivered command after revoke linearizes |
| ACK/result vs credential revoke | either transition commits before revoke or is rejected; cancellation preserves execution uncertainty |
| Two heartbeats, same generation | only monotonic sequence advances are accepted |
| Old generation heartbeat vs new generation heartbeat | once retired, old generation cannot become current |
| Command expiry vs ACK/result | exactly one terminal/accepted outcome wins; expiry must not silently roll back |
| Two lifecycle commands for one child | database unique index and transaction logic prevent concurrent active lifecycle commands |
| Same command idempotency key, changed operation/parameters | conflict; original command remains unchanged |
| Credential rotation retry vs second rotation | stable first response or superseded result; never two active credentials |
| Installation disable vs any child operation (target) | no child operation accepted after disable linearizes |
| Detach vs poll/ACK/result (target) | old installation loses authority; ambiguous in-flight execution is quarantined |
| Restore vs Agent ingress (target) | ingress remains blocked until restored lifecycle state is reconciled |

Tests should use barriers and explicit transaction coordination, not timing-only sleeps.

## 7. Cross-entity invariants required for v2

Before claiming the installation topology is implemented, enforce:

### Installation
- immutable installation ID and public-key thumbprint;
- one active cryptographic identity per installation under the documented rotation policy;
- installation lifecycle state and disable timestamp;
- owner identity derived from Backend authentication;
- clone reset before enrollment; no shared image credential or copied private key.

### Child server
- independent child ID and operational configuration;
- exactly one active installation attachment at a time;
- owner consistency between installation and child enforced by database constraints;
- attachment history retained after detach/transfer;
- child process generation and command journal remain child-scoped.

### Credential/key
- installation credential is distinct from child operational identity;
- installation disable/revoke is checked transactionally by every child operation;
- v1 bearer credential remains limited to its existing child and is never silently promoted to installation-wide authority;
- key rotation has explicit old/new proof, atomic promotion, replay protection and recovery behavior.

### Process
- installation Agent process lifecycle is separate from child game-server process lifecycle;
- child process generation is unique to each child;
- old installation cannot poll, ACK, report results or heartbeat a detached child;
- a replacement installation cannot attach until old authority is fenced and uncertain commands are reconciled.

### Command
- every command belongs to exactly one child;
- every command delivery is bound to the child process generation;
- command actor and owner authorization are recorded at creation;
- terminal outcomes are immutable;
- revocation/detach never represents unknown remote execution as confirmed stopped.

## 8. Target lifecycle state model

Do not collapse all entities into one shared status column. Keep independent state machines and define cross-entity guards.

Suggested conceptual states (not implemented):
- Installation: `pending_enrollment`, `active`, `disabled`, `revoked`, `recovery_required`, `decommissioned`.
- Child attachment: `unattached`, `attached`, `detach_pending`, `quarantined`, `detached`, `transfer_pending`.
- Credential/key: `pending`, `active`, `rotation_pending`, `revoked`, `superseded`.
- Child process: existing process states `stopped`, `starting`, `running`, `stopping`, `failed`, `unknown`, plus separate generation identity.
- Command: current command states, with terminal state immutability and explicit execution certainty.

Each transition needs:
- authenticated actor or Agent identity;
- source state and allowed target state;
- transaction boundary and lock order;
- idempotency behavior;
- audit event;
- retry/recovery semantics;
- race tests and final-state assertions.

## 9. Lock order and transaction boundaries

Current v1 child operations use a child-server-first lock order. Do not introduce parent installation locks into selected code paths while leaving other paths child-first.

Target global order for transactions touching both parent and child:
1. installation row;
2. child rows in deterministic sorted ID order;
3. credential/key rows;
4. command rows in deterministic sorted ID order;
5. append-only audit/event writes.

Transactions must not include network calls or process-control operations. Use durable outbox/inbox handoff for work that must cross the database/process boundary. Keep transactions short and define retry handling for deadlocks and serialization failures.

For multi-child installation actions, all child locks must be acquired in deterministic order. Avoid partially applying fan-out state changes; use a durable operation/outbox record if a single large transaction is unsuitable.

## 10. Recovery, detach and replacement

No complete v2 recovery, detach, transfer or host replacement workflow was found in the reviewed v1 handler/schema.

Required safety behavior:
- lost or compromised host: disable old installation identity first;
- replacement host: new installation ID and new key, never reuse copied private key;
- child reassignment: only after old host is fenced and command/process outcomes are reconciled;
- detached child: old installation cannot heartbeat, poll, ACK or report results;
- delivered/accepted/running command with uncertain remote execution: quarantine or mark execution-unknown, do not auto-retry non-idempotent action;
- restored stale database: hold Agent ingress closed until credentials, installation state, process generations and commands are reconciled.

## 11. Test plan and acceptance gates

Add PostgreSQL 19 integration tests for:
1. every current v1 state transition and every rejected transition;
2. expiry followed by late ACK and late result, asserting durable `expired` state and audit;
3. duplicate ACK/result with identical and changed payloads;
4. revoke/rotate racing with heartbeat, poll, ACK, result and owner command creation;
5. generation changes racing with delayed old-generation traffic;
6. concurrent same-key and conflicting-key idempotency operations;
7. audit insertion failure rolling back the corresponding state mutation;
8. trigger/constraint behavior under the actual runtime DB role;
9. parent installation with multiple children and owner mismatch rejection;
10. installation disable racing with every child endpoint;
11. detach and reattach with in-flight command uncertainty;
12. stale backup restore and ingress quarantine;
13. key rotation, old-key replay and clone identity reset;
14. deadlock and serialization retry behavior under multi-child operations.

Acceptance requires:
- documented state-transition tables for each entity;
- no illegal transition accepted by handler/store/database;
- terminal states immutable;
- exact idempotency semantics defined and tested;
- every mutation and its audit evidence commit atomically;
- expiry transitions persist even when the triggering ACK/result is rejected;
- no cross-owner or cross-installation child operation;
- installation and child lifecycle remain distinct;
- parent-first lock order is applied consistently;
- all tests pass on PostgreSQL 19 with exact CI evidence recorded.

## 12. Severity register

| ID | Severity | Finding | Action |
|---|---|---|---|
| LIFE-101-01 | High | ACK/result expiry UPDATE can be rolled back by later conflict branch | Fix transaction outcome and add DB integration tests |
| LIFE-101-02 | Critical | Parent Installation lifecycle and parent-child relation are absent | Implement v2 parent model before claiming multi-child Agent |
| LIFE-101-03 | High | Duplicate ACK/result checks do not compare replay payload | Define exact-vs-state-only idempotency and test |
| LIFE-101-04 | High | Full command transition graph is not enforced by DB schema alone | Formalize and test all transitions |
| LIFE-101-05 | High | Detach/transfer/recovery state machines are absent | Design durable lifecycle and fencing workflow |
| LIFE-101-06 | High | Installation-level disable cannot currently fence all child operations | Add parent state checks in every child transaction |
| LIFE-101-07 | Medium | Challenge expiry uses application clock while redemption uses DB clock | Unify time authority |
| LIFE-101-08 | Medium | Installation process identity is not separate from child process generation | Add installation-scoped lifecycle identity |

## 13. Change and verification limits

Documentation only. No source code, SQL migration, database, CI configuration, deployment, VPS setting or secret was changed. No tests, build, typecheck, CI, database query, live race, load test or fault-injection test was executed.

This audit is not a statement that the reviewed defects have been fixed. They remain open until code changes and recorded PostgreSQL 19 test evidence are reviewed.
