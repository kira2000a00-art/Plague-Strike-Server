# Capacity accounting for ambiguous provider create outcomes

## Finding

A provisioning operation can call the provider's create API, the provider can create a VM, and the response can be lost before the backend stores `provider_server_id`. If later recovery reaches a dead-letter state while provider lookup is ambiguous or unavailable, the database has no provider ID even though a billable resource may exist.

A dead-letter row with a null provider ID is therefore not sufficient evidence that no external resource exists. Excluding every such row from fleet accounting can allow replacement provisioning and exceed the intended resource/spend cap.

## Change

The provisioning worker now persists `resource_may_exist = TRUE` under its current, unexpired lease before calling the provider lookup or create API. A failed or ambiguous lookup cannot prove that an earlier attempt did not create a resource. A stale worker cannot set this marker or proceed with provider I/O.

Capacity accounting counts a dead-letter operation when either:
- a provider resource ID is persisted; or
- `resource_may_exist` is true.

A dead-letter operation that failed before any provider create call and has no provider resource ID does not consume a fleet slot. The marker is monotonic: an ambiguous result never silently releases capacity.

## Recovery behavior

Operators must reconcile a dead-letter operation with the provider before treating a possible resource as absent. Retrying the same durable operation reuses its operation UUID as the provider idempotency key. A provider adapter must implement the documented idempotency contract and must be able to locate a resource by operation ID. If the provider cannot authoritatively resolve the outcome, the backend intentionally keeps the capacity reserved.

This change does not add an automatic provider-specific "definitely absent" proof or an admin endpoint to clear the marker. Those require a selected provider and an audited reconciliation workflow.

## Validation

The PostgreSQL integration tests cover:
- a lost create response after the fake provider has created a resource;
- a later ambiguous provider lookup that dead-letters the operation;
- persistence of `resource_may_exist`;
- capacity remaining reserved for that uncertain resource;
- a dead-letter operation that never reached provider create not consuming capacity.

The fake adapter and PostgreSQL tests do not establish the eventual-consistency or idempotency semantics of a real cloud provider.
