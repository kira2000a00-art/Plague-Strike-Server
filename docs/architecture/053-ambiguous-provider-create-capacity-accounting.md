# Capacity accounting for ambiguous provider create outcomes

## Finding

A provisioning operation can call the provider's create API, the provider can create a VM, and the response can be lost before the backend stores `provider_server_id`. If later recovery reaches a dead-letter state while provider lookup is ambiguous or unavailable, the database has no provider ID even though a billable resource may exist.

A dead-letter row with a null provider ID is therefore not sufficient evidence that no external resource exists. Excluding every such row from fleet accounting can allow replacement provisioning and exceed the intended resource/spend cap.

## Change

The provisioning worker now persists `resource_may_exist = TRUE` under its current, unexpired lease immediately before calling provider `createServer`. A stale worker cannot set this marker or proceed with the provider call. The marker is monotonic, is also set when a provider resource ID is successfully recorded, and is introduced by migration `062_provider_resource_may_exist_capacity_marker.sql` (existing rows with a provider ID are backfilled; legacy `pending` and `dead_letter` rows are conservatively marked because an older worker may have called the provider before this marker existed).

Capacity accounting counts a dead-letter operation when either:
- a provider resource ID is persisted; or
- `resource_may_exist` is true.

A dead-letter operation created by the new worker that failed before any provider create call and has no provider resource ID does not consume a fleet slot. During migration, legacy `dead_letter` rows are conservatively marked as possibly provisioned because their pre-marker execution history cannot prove that no provider call occurred. The marker is monotonic: an ambiguous result never silently releases capacity. Legacy `pending` rows are also marked so that a create call already in progress under the previous worker version cannot later become an unreserved dead letter.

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


## Termination capacity release

A registered server remains part of global and regional fleet capacity after the local registry changes its status to `terminated`. The capacity planner releases that slot only when the matching `provider_operations` row is `completed` and includes a valid persisted provider confirmation (`terminated` or `already_absent`, confirmation reference, and database confirmation timestamp).

A queued, processing, dead-letter, or legacy completed operation without confirmation does not release capacity. A terminated server with no matching termination operation is also counted conservatively. The same rule applies to both global and regional fleet limits. The integration test verifies that demand cannot create a replacement intent before confirmation and can do so after the confirmation transaction is persisted.

This is accounting evidence, not proof that a real provider adapter is correctly implemented. A real adapter must only return confirmation after an authoritative provider state lookup or equivalent provider guarantee.
