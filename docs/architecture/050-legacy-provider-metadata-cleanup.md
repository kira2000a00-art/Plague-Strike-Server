# Legacy provider metadata cleanup

## Risk

Older provider provisioning worker versions persisted the complete metadata object returned by a provider adapter. That object was not guaranteed to contain only Plague-Strike orchestration tags and could retain unrelated provider-side values, including credentials or bootstrap material.

## Remediation

Migration `036_scrub_legacy_provider_metadata.sql` rewrites every non-null metadata object for a persisted provider resource to exactly:

- `psz_managed_by=plague-strike`
- `psz_operation_id=<operation UUID>`

The operation UUID is read from the durable PostgreSQL row, not trusted from the existing JSON value. The migration does not change provider resource IDs, provisioning phases, registration state, or external provider resources.

New writes are separately restricted by the provisioning worker and PostgreSQL store validation in the provider metadata data-minimization change.

## Validation

The PostgreSQL integration test seeds a legacy metadata object containing fake token and bootstrap fields, runs the migration SQL, and asserts that only the two orchestration keys remain.

This migration only cleans the backend's persisted JSON. It does not revoke credentials that may have been exposed to external provider metadata, logs, backups, or other systems; provider-specific review is still required before production use.
