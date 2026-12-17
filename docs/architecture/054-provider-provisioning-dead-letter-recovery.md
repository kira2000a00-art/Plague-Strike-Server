# Provider provisioning dead-letter recovery

## Operator endpoint

The private orchestrator control plane exposes:

- `POST /internal/provider-provisioning/{operationId}/retry`
- Required service permission: `server:maintenance`
- Authentication: the existing signed service-request scheme, including timestamp and one-time nonce.
- Request body: an empty JSON object.

The API runtime wires `PostgresProviderProvisioningStore` into the control handler. A route is not enabled when the provisioning store is not supplied.

## Retry behavior

Manual retry is limited to three accepted requeues per provisioning operation. Every request is recorded in `provider_provisioning_admin_audit`, including denied/not-found outcomes, actor principal, operation ID, prior automatic failure count, manual retry count, provider resource ID (if known), and timestamp. The operation row is locked while the outcome, state transition, and audit record are committed in one transaction.

The existing operation UUID and idempotency key are retained. Total worker claim count (`attempts`) remains monotonic. The automatic failure counter is reset to start a fresh automatic retry window after an explicitly approved manual retry. The manual retry counter is not reset.

The operation resumes from its durable phase:
- No persisted provider resource ID: `pending`, so the worker performs provider lookup by the original operation UUID before attempting an idempotent create.
- Provider resource ID present but no registration request: `resource_created`.
- Registration request present: `registration_pending`.

The retry transition does not clear provider identity, metadata, registration identity, or any provider-resource uncertainty marker. In particular, `resource_may_exist` must remain set when the provider create outcome is ambiguous. A retry is not proof that the resource is absent.

## Limits

This is a bounded retry mechanism, not provider reconciliation. It does not declare an uncertain resource deleted, clear uncertainty, or release capacity. Those actions require a separate provider-specific authoritative inspection/termination workflow. The audit table is application-level audit data; database superusers can still alter it, so production tamper-evidence and external log export remain deployment concerns.

CI integration tests use disposable PostgreSQL and the fake provider. They do not validate a real provider's lookup consistency, idempotency, or billing semantics.
