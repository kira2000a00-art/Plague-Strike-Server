# Trusted provider adapter loading and security boundary

## Current execution model

Provider adapters are dynamically imported by the provider-operation and provider-provisioning worker processes. The adapter executes in the same Node.js process as its worker. It therefore has the worker's operating-system identity, network access, environment, open database pool, and access to process-visible systemd credential files.

An adapter is trusted application code, not an untrusted plugin. The interface type checks only verify required methods at startup; they are not a sandbox and do not constrain what imported JavaScript can do.

## Enforced module path policy

Both provider worker entry points call `assertTrustedProviderAdapterPath` before dynamic import.

The default trusted directory is:

```text
/opt/plague-strike/providers
```

The adapter file and every directory between it and that root must:
- be owned by UID 0 (root);
- not be group-writable or world-writable;
- be a real directory/file, not a symbolic link;
- resolve to the same canonical path (no symlinked path components).

The adapter must be a regular file beneath the trusted root. Absolute paths outside that directory are rejected. Both provider worker systemd units explicitly set `NODE_ENV=production` and unset `PSZ_TEST_PROVIDER_ADAPTER_ROOT`; the test-only override is therefore unavailable through their environment files. In production, the trusted root and owner UID cannot be overridden through worker environment variables. The systemd worker user must have read/execute access only; it must not be able to replace the adapter or any parent directory.

Recommended deployment permissions are root-owned directories with mode `0755` and root-owned adapter files with mode `0644`. The deployment process, not the worker, updates adapter code. Never put provider modules in `/tmp`, a writable home directory, a user upload directory, or a path writable by the service account.

## Secrets and logging

The worker's adapter runs in-process. This means path validation prevents an untrusted path from being loaded, but it does not isolate adapter code from database credentials or other process-visible secrets. Do not treat TypeScript interfaces, `LoadCredential`, or systemd filesystem protections as a sandbox.

Adapter implementations must:
- never log access tokens, private keys, database URLs, credential file contents, request authorization headers, or raw provider responses that may contain secrets;
- emit only stable, sanitized error codes and non-sensitive operation identifiers;
- use bounded network timeouts and honor the supplied `AbortSignal`;
- use the durable operation ID as the provider idempotency key where supported;
- reconcile by operation metadata before retrying an operation whose response may have been lost;
- validate provider resource IDs, ownership metadata, region, image/build and requested capacity before returning a resource to the worker.

The worker catches startup failures and emits a generic error code. It cannot prevent trusted adapter code from writing secrets to stdout/stderr itself; adapter logging must be reviewed as part of provider integration.

## Required before production provider integration

The cloud provider has not yet been selected, and no real cloud adapter is included. Do not add guessed provider token names or grant broad account credentials.

When a provider is selected, create a provider-specific security review covering:
1. provider IAM role/token scope limited to the required server lifecycle actions and regions;
2. credentials delivered through a dedicated secret source and rotated without exposing values in environment dumps or logs;
3. idempotency and lookup behavior after request timeouts, lost responses and process crashes;
4. provider account/project/region allowlists, resource labels and spend quotas;
5. TLS verification, API endpoint allowlists where feasible, request timeouts, retry classification and rate limits;
6. whether the adapter should move to a separate OS process/service with a narrower credential and database permission set.

A separate process/service is the preferred isolation boundary if the provider SDK or its transitive dependencies are not fully trusted. It should receive a narrow request over authenticated local IPC and should not receive the API worker's database URL or registration-encryption key.

## Validation

Automated tests cover path traversal/out-of-root rejection, symbolic links, writable files/directories, and accepted read-only files under a trusted root. The process integration test uses a separate temporary trusted root only when `NODE_ENV=test` and `PSZ_TEST_PROVIDER_ADAPTER_ROOT` are both set. This override exists only to test worker crash recovery without writing to `/opt`; production systemd units pin `NODE_ENV=production`, explicitly unset `PSZ_TEST_PROVIDER_ADAPTER_ROOT`, and always use `/opt/plague-strike/providers` owned by root. These tests validate the local filesystem policy; they do not prove production ownership/permissions or provider API security. Validate the installed directory ownership and modes on the target VPS before enabling a real adapter.
