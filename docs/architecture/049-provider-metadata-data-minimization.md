# Provider metadata data minimization

## Purpose

Provider adapters are trusted in-process code, but provider APIs may return metadata beyond the orchestration tags that Plague-Strike needs. Persisting arbitrary provider metadata risks retaining access tokens, bootstrap material, or unrelated provider-side values in PostgreSQL.

## Policy

The provisioning worker persists exactly two provider metadata fields:

- `psz_managed_by=plague-strike`
- `psz_operation_id=<durable provisioning operation UUID>`

The worker explicitly projects these two values before calling the store. The PostgreSQL store independently rejects any metadata object with extra keys, missing keys, or mismatched values. This second validation is intentional defense in depth.

Provider adapter responses may contain additional metadata in memory, but those fields are not written to the provisioning operation row. Provider adapter logging and network tracing must still avoid serializing full provider responses.

## Validation scope

The PostgreSQL integration test supplies an additional `api_token` field and verifies that persistence is rejected. The existing provisioning flow tests verify that the two required orchestration fields continue to be stored and used for resource identity checks.

This is not a substitute for provider-specific review of API response handling, logs, IAM permissions, or secret-manager integration.
