# Provisioning recovery after lease expiry during provider create

This change set composes the ambiguous-resource marker, explicit provider lookup outcomes, and lease fencing into one worker path.

## Required ordering

1. Claim the durable provisioning intent and receive a fresh lease token.
2. Verify the lease is current.
3. Persist `resource_may_exist = true` using the same operation ID and lease token.
4. Look up the provider resource by the original operation UUID.
5. Create only when the adapter returns `confirmed_absent`, after another lease check, and always with the same operation UUID as idempotency key.
6. After the provider call, verify the lease again before inspection and before recording the resource.
7. If the lease expired during the request, the stale worker cannot persist the provider ID. The uncertainty marker remains set.
8. The next worker uses the same operation UUID, looks up the provider resource, and records the existing resource rather than issuing a second create.
9. Capacity planning counts a dead-letter operation when a provider ID is known or `resource_may_exist` is true.

## Test coverage

The PostgreSQL integration scenario blocks the fake provider create call, expires the lease while the call is in flight, then lets the provider create one resource and return. It asserts that the old worker cannot persist the ID, that the uncertainty marker remains durable and consumes a fleet slot even in dead-letter state, and that a new worker discovers the resource by the original operation UUID without creating another.

## Limits

The test uses PostgreSQL and a deterministic fake provider. It does not prove real-provider consistency, atomic idempotency, or billing behavior. A real adapter must return `confirmed_absent` only with authoritative provider evidence and must atomically deduplicate concurrent/repeated create requests for the same operation key. If it cannot prove absence, it must return `indeterminate`.

The uncertainty marker is deliberately conservative. Clearing it requires a future provider-specific reconciliation procedure with authoritative evidence; this change does not silently release capacity.
