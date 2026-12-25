# 035 — Durable provider provisioning and crash reconciliation

## Status and scope

This is the provider-neutral contract for creating official Dedicated Server resources. It closes the crash window between an external provider accepting a create request and the backend recording the returned provider resource ID.

This branch implements the provider-neutral PostgreSQL intent store, leased worker, adapter contract, deterministic fake provider and handoff to the existing registration outbox. It does not select a vendor, call a real cloud API, provision a VM, create paid resources or configure billing. A concrete provider adapter is not included and is not production-approved until it proves the idempotency and lookup contract below against that provider's API.

Provider-neutral credential-delivery orchestration and readiness gating are described in architecture document 036. A concrete provider secret-manager adapter and actual Unreal Dedicated Server startup remain separate follow-up work.

## Required ordering

1. Persist a provisioning intent in PostgreSQL before any provider API call.
2. Give the intent a stable UUID. This UUID is the provider idempotency key and the PSZ resource correlation ID.
3. Claim the intent with a bounded lease. Never hold a database transaction open during provider network I/O.
4. Reconcile before creating: ask the adapter to find a resource carrying the exact PSZ provisioning operation ID.
5. If found, validate its PSZ ownership metadata and immutable requested configuration. Do not adopt a resource with mismatched metadata.
6. If not found, call create with the same stable operation UUID as the idempotency key and include immutable PSZ metadata.
7. Persist the provider resource ID and immutable provider facts. If the worker crashes before this write, the next attempt repeats step 4 and discovers the same resource.
8. Hand the resource to the existing server-registration outbox. Its unique providerServerId and immutable metadata make enqueue replay idempotent. If the worker crashes after enqueue but before acknowledging provisioning, the next attempt gets the existing registration request rather than generating another set of credentials.
9. Mark provisioning complete only after the registration outbox reports the corresponding registration as completed and returns the PSZ serverInstanceId.

## Matchmaking capacity planner

The matchmaking worker can optionally invoke `PostgresCapacityPlanner` after its allocation attempts. The planner is disabled unless `CAPACITY_PLANNER_ENABLED=true`. When enabled, its machine type, image ID, game port, max player count, region and build ID come only from trusted worker environment configuration; matchmaking ticket fields cannot select provider machine/image settings.

Each planner pass:
1. Takes one global PostgreSQL transaction advisory lock shared by all planner instances and regions.
2. Counts unexpired waiting Containment tickets in complete groups of ten plus unexpired `allocation_pending` matches for the configured region/build.
3. Counts fresh idle `ready` servers, servers still in `provisioning`/`starting`, and durable provisioning intents.
4. Creates at most one new provisioning intent in the same transaction only when estimated demand exceeds ready/warming/in-flight capacity and both global and regional fleet caps allow it.
5. Uses the existing provisioning worker/outbox/bootstrap pipeline; it never calls the provider directly.

Required settings when enabled:
- `CAPACITY_PLANNER_REGION`
- `CAPACITY_PLANNER_BUILD_ID`
- `CAPACITY_PLANNER_MACHINE_TYPE`
- `CAPACITY_PLANNER_IMAGE_ID`
- `CAPACITY_PLANNER_MAX_SERVERS_GLOBAL`
- `CAPACITY_PLANNER_MAX_SERVERS_PER_REGION`

Optional bounded settings:
- `CAPACITY_PLANNER_GAME_PORT` (default 27015)
- `CAPACITY_PLANNER_MAX_PLAYERS` (default 10; minimum 10)

The fleet caps count non-terminated registered servers and outstanding provisioning intents, including dead-letter intents that may represent an existing provider resource. This is a hard resource-count ceiling, not a monetary budget: actual currency spend cannot be enforced until a concrete provider and trustworthy pricing/usage data are selected. The planner does not auto-terminate idle servers. Enabling it only writes durable intents; an independently configured provider worker and trusted provider adapter are still required to create resources. Production enablement requires explicit operator configuration and separate authorization for any paid provider account/resources.

## Provider adapter contract

The provider-neutral adapter must expose:
- findServerByProvisioningOperationId(operationId, signal): returns a discriminated result, either `{ status: "found", resource }` or `{ status: "authoritatively_absent", absenceConfirmationId }`;
- createServer({ idempotencyKey: operationId, immutableSpec, metadata, signal }): creates or returns the same resource for repeated use of that key;
- inspectServer(providerServerId, signal): returns authoritative resource identity, metadata and state.

The adapter must never encode an unknown lookup result as absence. Timeouts, rate limits, eventual-consistency gaps, ambiguous duplicate matches, generic 404/5xx responses and provider lookup failures must reject with a bounded provider error. The worker accepts an absence result only when its confirmation reference is a non-empty bounded identifier, and only then proceeds to mark capacity as possibly occupied and issue create. An invalid or missing absence reference fails closed and cannot trigger create.

Both mechanisms are mandatory for an unattended production adapter:
- provider-native idempotent create keyed by the stable operation UUID. This is required to protect against overlapping requests when a worker lease expires while an earlier provider request is still in flight;
- authoritative lookup by the immutable, unique PSZ operation tag/metadata field. This is required to recover resources after a lost response and after the provider's idempotency-key retention window.

The lookup adapter must not return `null`: it must return the discriminated `found` or `authoritatively_absent` result defined above. It may return `authoritatively_absent` only when it can authoritatively establish that no matching resource exists and can provide a non-empty confirmation reference matching the worker's bounded identifier format. Timeouts, rate limits, eventual-consistency gaps and generic 404/5xx responses must be surfaced as retryable/unknown errors, never converted to absence. If the provider cannot guarantee both idempotent create and authoritative lookup, it is not safe for unattended provisioning and must not be enabled.

The adapter must reject ambiguous duplicate matches, foreign resources, metadata mismatches and unsupported resource states. It must not treat arbitrary 404/timeout/5xx responses as proof that no resource exists. Provider API errors are reduced to bounded machine-readable codes; raw responses, credentials and secrets are not written to logs or PostgreSQL.

## Durable state and leases

The provisioning table is independent from:
- server_instances (created only after successful registration);
- provider_operations (termination lifecycle);
- server_registration_outbox (backend registration after a provider resource exists).

Implemented lifecycle in migration 026 (`provider_provisioning_operations`):
- pending: intent persisted, ready for reconciliation/create;
- resource_created: provider resource ID and validated metadata persisted;
- registration_pending: registration outbox accepted the immutable resource details;
- completed: backend registration completed and serverInstanceId persisted;
- dead_letter: bounded retries exhausted or a permanent conflict requires operator review;
- cancelled: intent cancelled before a resource exists.

Every claim uses FOR UPDATE SKIP LOCKED, a random lease token and database-clock expiry. Total claims and actual failure attempts are counted separately so normal polling while the registration outbox is pending does not exhaust the retry budget. The phase (`pending`, `resource_created`, `registration_pending`) is preserved separately from lease ownership so a reclaimed operation resumes at the correct boundary. Acknowledge/fail operations require the current lease token and unexpired lease. Expired work is reclaimable. The operation UUID never changes across retries or operator requeue. A unique caller-supplied idempotency UUID prevents duplicate intents; reusing it with a different immutable specification returns conflict.

## Crash recovery matrix

| Failure point | Durable state | Recovery |
|---|---|---|
| Before intent commit | No provider call is permitted | Caller retries intent creation |
| After intent commit, before provider call | pending | Worker reconciles, then creates |
| Provider accepted create, response lost | pending/processing | Worker finds resource by operation UUID or repeats idempotent create |
| Provider response received, worker crashes before DB write | pending/processing | Same lookup/idempotent create returns the same resource |
| Resource ID saved, before registration enqueue | resource_created | Worker enqueues registration |
| Registration enqueue committed, worker crashes before provisioning acknowledgement | resource_created/registration_pending | Idempotent enqueue returns existing request and credentials |
| Registration committed, worker crashes before provisioning completion | registration_pending | Worker observes completed registration and records serverInstanceId |
| Provider returns conflicting or ambiguous resource | dead_letter | Operator inspects; never create a second resource blindly |

## Database and registration consistency

The provisioning worker must not create server_instances directly. It must use the existing registration API/outbox contract. The registration request remains responsible for issuing and protecting heartbeat and process admission credentials.

The worker's registration enqueue is replayable: the unique providerServerId and immutable registration metadata return the original request and the original encrypted credentials. The handoff is at-least-once, not exactly-once. Correctness comes from stable operation IDs, provider idempotency/lookup, immutable metadata validation, and the existing registration outbox's unique providerServerId behavior.

The system must never infer that a provider resource was deleted because a local operation timed out. Resource deletion is the existing provider termination workflow, with its own idempotency and reconciliation.

## Required automated tests

A fake provider must support deterministic fault injection at every external boundary. Tests must cover:
- intent persistence before any provider call;
- duplicate intent submission;
- two workers racing to claim;
- worker crash after provider create but before provider ID persistence;
- lost create response followed by lookup/recovery;
- repeated create with the same idempotency key returning one resource;
- metadata mismatch and duplicate-match rejection;
- resource ID persistence followed by crash before registration enqueue;
- crash after registration enqueue but before provisioning acknowledgement;
- registration response lost/replayed without new credentials;
- stale lease cannot acknowledge or fail a reclaimed operation;
- retry backoff, dead-letter, explicit operator requeue;
- bounded logs and error codes contain no raw provider response or secrets.

The repository test suite uses disposable PostgreSQL 19 and `FakeDedicatedServerProvisioningProvider`. The fake supports a lost-create-response fault and ambiguous lookup simulation. Passing CI does not certify a real provider adapter.

## Security and operational boundaries

- Provider credentials belong in a secret manager only when a provider is selected; they must never be committed or stored in the provisioning table.
- The worker loads only an explicitly configured absolute path to trusted adapter code (`PROVIDER_WORKER_ADAPTER_MODULE`). It does not accept adapter code or executable configuration from clients.
- The worker uses the dedicated `SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64` to enqueue registration credentials; it does not send those credentials to the provider or VM.
- This stage does not deliver heartbeat or process admission credentials to a VM.
- No shell commands, arbitrary startup scripts, public SSH ingress, or provider user-data secrets are accepted from clients.
- Resource type and image are represented by validated immutable identifiers. When the optional capacity planner is enabled, its trusted worker configuration selects the region, build, image, machine type, port and capacity; ticket fields cannot select machine/image settings. Provider-specific allowlists and validation of these identifiers against an actual vendor catalog remain the responsibility of a concrete adapter before production.
- No provider account, cloud resource, paid plan, deployment, billing or real secret is authorized by this document.
- A later stage must implement secret-manager delivery, boot-time secret retrieval, process identity validation, heartbeat, graceful shutdown and real Linux Dedicated Server startup/join tests.

## Production readiness gate

The fake adapter and PostgreSQL orchestration are implemented; no concrete provider adapter is included. A concrete adapter is not production-ready until:
1. Provider documentation confirms idempotency or authoritative metadata lookup semantics.
2. A disposable non-production provider account is explicitly authorized.
3. Integration tests create, lose responses, rediscover, validate and clean up a resource without duplication.
4. Provider credentials are supplied by a secret manager with least privilege.
5. Cost limits, region allowlists, network policy, cleanup and alerting are reviewed.
6. User separately approves any paid cloud account/resource and deployment.
