# 036 — Dedicated Server process bootstrap and readiness

## Scope and status

This stage adds a durable, provider-neutral handoff after provider resource creation and backend registration. It defines how the trusted worker obtains the already-encrypted registration credentials, asks a trusted provider adapter to place them in the target instance's secret store, starts the Dedicated Server process, and waits for both provider process readiness and an authenticated PSZ `ready` heartbeat for the enrolled process generation.

This implementation includes PostgreSQL orchestration, a fake provider adapter and automated integration tests only. It does not include a real cloud SDK, provider account, secret manager, VM, deployment, production credentials or Unreal Engine binary. A concrete provider adapter must be implemented and audited after a hosting provider is selected.

## Required ordering

1. A provisioning operation and its registration outbox entry must both be completed.
2. The bootstrap worker creates one durable initial-start operation for the provisioning operation, referencing the registration request, server instance, provider resource and currently enrolled process generation. It may do so while the registered server is `provisioning` or `offline`: if the stale-server sweep marks a never-started instance offline after the startup timeout, initial bootstrap must still recover it. Process credential rotation/restart after this initial bootstrap is a separate workflow.
3. The worker decrypts heartbeat and process-admission credentials only in trusted process memory, using the existing dedicated registration encryption key. It retrieves them only for the exact completed registration and matching server/process generation.
4. The provider adapter delivers both credentials to the target instance's protected secret store using an idempotency key derived from the bootstrap operation and generation. It returns only a non-secret receipt identifier.
5. Only after secret delivery is durably acknowledged does the worker request process start, again with a stable idempotency key. The worker persists the validated provider start receipt before the registry may promote a provider-managed server to `ready`.
6. The registry accepts and records an authenticated `ready` heartbeat before the start receipt only as a heartbeat observation; it keeps the server in `starting`, so allocation cannot select it. After the exact-generation start receipt is persisted, a fresh authenticated `ready` heartbeat may promote the server to `ready`.
7. The worker polls provider process state. It marks bootstrap ready only when the provider reports the expected generation ready and the registry has received a fresh authenticated heartbeat with status `ready` for that same generation.

## Secret handling

- Raw credentials are never added to the bootstrap table, provider metadata, operation receipts, logs or API responses.
- The existing `server_registration_outbox` remains the only durable copy of these credentials and stores AES-256-GCM ciphertext.
- The worker decrypts credentials only immediately before provider delivery and passes them only to the trusted adapter call.
- The adapter contract requires idempotent secret delivery for a given operation/generation. Repeating a delivery must replace or recover the same version without exposing secret values.
- The provider adapter must use the provider's secret manager or an equivalent authenticated private channel; public metadata, user-data, command-line arguments and ordinary instance tags are not acceptable secret transport.
- This repository cannot prove that a future provider adapter meets these requirements. Production enablement requires provider-specific review.

## Durable recovery

Migration 027 stores operation identity, references, process generation, non-secret delivery/start receipts, phase, retry state and lease ownership. There is one initial bootstrap record per provisioning operation; later credential rotation and process restart require a separate generation-aware secret-delivery workflow. It never stores plaintext credentials.

For provider-managed provisioning operations, credential rotation is fenced until the initial bootstrap operation reaches `ready`. This prevents the generation-1 credential encrypted in the registration outbox from being revoked before the bootstrap worker delivers it. The bootstrap material reader also compares the decrypted admission credential digest with the registry's currently active digest and fails closed instead of delivering a stale credential. After initial bootstrap, the orchestrator must retain each rotation candidate durably and use a generation-aware provider secret-delivery/restart workflow; the initial bootstrap operation is not reused for later generations.

- `pending`: deliver credentials.
- `secrets_delivered`: request process start.
- `start_requested`: poll process state and wait for an authenticated ready heartbeat.
- `ready`: provider and registry both confirmed the expected process generation.
- `dead_letter`: operator review is required.

Claims use `FOR UPDATE SKIP LOCKED`, expiring leases and fencing tokens. Delivery and start calls use stable idempotency keys so a worker crash after an external success but before database acknowledgement can safely replay the same operation. The phase advances only after the corresponding external action returns a validated receipt.

Termination is fenced against incomplete managed bootstrap. `markTerminated` refuses while a completed provider provisioning + registration pair has no bootstrap operation in `ready` or `dead_letter`. This includes the interval before the bootstrap row is enqueued and the `pending`, `secrets_delivered`, and `start_requested` phases. It prevents a termination request from racing an accepted credential-delivery or process-start action. A dead-letter bootstrap can be terminated after operator review; a ready bootstrap can be drained and terminated through the normal lifecycle.

## Readiness criteria

A provider process reporting ready is not sufficient by itself. The registry requires the provider-managed bootstrap operation to contain a persisted start receipt for the exact `process_generation` before an authenticated `ready` heartbeat can promote the server to `ready`. An earlier ready heartbeat is accepted as telemetry but leaves the server `starting`, which is not allocatable. The worker also requires the provider to report the expected generation ready and the registry to have a fresh authenticated heartbeat. The registry may already have advanced from `ready` to `allocated`, `in_match` or `draining` if matchmaking or an operator action wins the race after the ready heartbeat; those allocator-owned states are accepted as proof that the server passed through ready. The heartbeat is authenticated with the independently provisioned heartbeat bearer and process admission credential. A stale or replaced process generation cannot complete bootstrap.

## Production boundaries

- No actual provider adapter or secret manager is included.
- No provider-specific allowlists, network policy, IAM roles or secret rotation mechanism are configured.
- No UE Dedicated Server process or heartbeat client is included.
- No paid cloud account/resource, deployment, production secret or billing is authorized.
- Actual UE 5.8 Linux Dedicated Server launch, authenticated heartbeat, restart and player-join tests remain blocked until the development PC and a separately approved test environment are available.
