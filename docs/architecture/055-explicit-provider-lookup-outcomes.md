# Explicit provider lookup outcomes

Provider lookup by provisioning operation ID is safety-critical. A missing result must not collapse confirmed absence and uncertainty into the same `null` value.

The adapter contract returns exactly one outcome:

- `found`: one resource was found. The worker inspects that exact provider resource ID and validates its immutable spec and ownership metadata before persisting it.
- `confirmed_absent`: the provider adapter has authoritative evidence that no resource exists for this operation ID, within the provider's documented consistency and idempotency contract. Only this outcome permits the worker to call create.
- `indeterminate`: the provider cannot currently prove either presence or absence, including ambiguous/multiple matches or temporarily unavailable lookup state. The worker schedules a retry and does not call create.

An adapter must not return `confirmed_absent` merely because a list/search API returned no result if that API is eventually consistent or otherwise cannot prove absence. A provider without an authoritative absence contract must return `indeterminate`; this deliberately sacrifices provisioning availability to avoid duplicate billable resources.

The worker uses the durable operation UUID as the provider idempotency key. This contract does not replace provider-side atomic idempotency: the selected provider must guarantee that concurrent/repeated creates for the same key cannot create multiple resources and that the same immutable spec is enforced.

## Validation boundary

The fake provider tests validate worker branching only. They do not establish that any real provider's lookup is authoritative, that absence is strongly consistent, or that its idempotency implementation is atomic. No production provider adapter is currently selected or validated.


At runtime, the worker validates the lookup response rather than relying only on the TypeScript interface. Unknown statuses, non-object responses, and malformed `found` resources fail closed and never authorize create. Only the exact `confirmed_absent` status reaches the create call.
