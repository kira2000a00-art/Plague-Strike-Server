# Provisioning dead-letter operator recovery

## Scope

The private orchestrator control plane exposes bounded inspection and explicit retry for
provider_provisioning_operations rows in dead_letter. It does not call a cloud provider,
force-delete a resource, or treat an uncertain provider lookup as proof of absence.

## Authenticated routes

All routes use the existing service-request HMAC contract, timestamp window, shared
PostgreSQL nonce claim, exact request-target/body signature, and reject browser Origin.

- POST /internal/provider-provisioning/dead-letters/summary — requires
  server:provisioning:read. Returns dead-letter count, count with resource_may_exist,
  and age of the oldest dead-letter row.
- POST /internal/provider-provisioning/dead-letters — same permission.
  Accepts only optional { "limit": 1..100 }; default 50. Returns bounded operational
  metadata only, never immutable specs, provider metadata, credentials, or raw errors.
- POST /internal/provider-provisioning/{operationId}/retry — requires
  server:provisioning:retry. Accepts an empty JSON object.

The orchestrator principal receives the read and retry scopes explicitly. A principal with
only one scope cannot use the other route.

## Retry invariants

Retry is a PostgreSQL transaction. If a provider resource ID is known, the corresponding
server row is locked first; draining or terminated servers cannot be resurrected.
The dead-letter row is updated only while its status is still dead_letter, so concurrent
operator retries yield at most one successful requeue.

The phase is reconstructed from durable evidence:

- No provider server ID: return to pending. If resource_may_exist is true, the
  worker must still perform the authoritative lookup before any create.
- Provider server ID but no registration request: return to resource_created.
- Registration request recorded: return to registration_pending.

Retry does not clear resource_may_exist or manufacture provider evidence.

## Operator audit

Migration 064 creates provider_provisioning_operator_audit. Each authenticated retry
attempt records the operation UUID, authenticated principal ID, action, outcome, and database
timestamp in the same transaction as the retry decision. The audit table has no foreign key
to the operational row so its evidence survives operational-row cleanup. No secrets, request
bodies, or provider response payloads are stored.

## Limitations

The list is bounded and oldest-updated first; cursor pagination and a general operator UI are
not part of this module. A concrete cloud provider adapter remains outside this scope. No
production migration or cloud resource operation is performed by these routes.
