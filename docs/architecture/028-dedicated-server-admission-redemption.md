# 028 — Dedicated Server admission redemption

## Route

The PostgreSQL API runtime registers:

`POST /internal/admission/redeem`

This is a private server-to-server endpoint. Browser Origin headers are rejected. The caller must authenticate with the active process-generation admission credential issued for the exact Dedicated Server instance.

## Process credential authentication

Registration returns two independent credentials:

- `pszsrv_` — heartbeat bearer only.
- `pszproc_` — admission workload credential for one process generation.

The raw `pszproc_` value is delivered to the Dedicated Server process through the trusted orchestrator's secret-delivery mechanism. PostgreSQL stores only its SHA-256 digest. The request supplies:

- `x-psz-server-instance-id`: exact server UUID;
- `x-psz-process-credential`: active `pszproc_` credential;
- `x-psz-process-timestamp`: Unix seconds, within 30 seconds of API time;
- `x-psz-process-nonce`: high-entropy per-request nonce.

The API resolves the credential against the active digest in `server_instances` and obtains the current `process_generation`. It then atomically claims the nonce in the shared PostgreSQL nonce store, namespaced by server UUID and generation. Invalid/rotated credentials fail authentication; repeated nonces are rejected. The old static per-server HMAC key configuration is not used by this endpoint.

The endpoint requires HTTPS and private service networking in deployment. The process credential is a 256-bit bearer secret; it must never be exposed to clients, logs, crash dumps or public server listings.

## Signed grant and process binding

The request body contains exactly one field:

~~~json
{
  "token": "<ES256 Admission Grant>"
}
~~~

The signed grant includes:

- canonical PSZ account subject and verified platform identity;
- match ID and server instance UUID;
- `server_process_generation`;
- reservation ID and unique grant ID;
- issuer, audience, issue/not-before/expiry times and protocol version.

The API verifies the ES256 signature with a pinned public key derived from server configuration. No token-controlled key URL or key lookup is accepted. It checks that the server UUID and process generation in the signed grant match the authenticated process credential.

## Atomic redemption and fencing

The PostgreSQL admission transaction:

1. locks the authoritative `server_instances` row;
2. verifies the server is not terminated and its current `process_generation` still equals the authenticated process generation;
3. updates only the matching unexpired `reserved` admission reservation with the same server UUID and generation;
4. inserts the globally unique grant ID into `consumed_admission_grants`;
5. commits before returning admission success.

Credential rotation takes the same server-row lock and increments the generation in one transaction. Rotation is permitted only while the server is `provisioning` or `offline`, reports zero connected players, and has no unexpired allocations or reservations. It is rejected for `starting`, `ready`, `allocated`, `in_match`, `draining` and `unhealthy` instances. This prevents credential rotation from fencing a process that may still be serving players or matches.

The orchestrator generates a candidate `pszproc_` credential and retains it until the operation is conclusively complete. The signed rotation request includes the expected current generation and candidate credential. If the response is lost, the orchestrator retries with a fresh service-request nonce but the same expected generation and candidate. When the database already contains that exact candidate at `expected generation + 1`, the API returns the same result without incrementing again. A different candidate or stale expected generation returns a conflict. PostgreSQL stores only the SHA-256 digest; the orchestrator must keep the candidate in its protected secret-delivery workflow and must not log it.

If redemption obtains the row lock first, that redemption commits before rotation; if rotation commits first, the old process generation is rejected. A stale process cannot redeem a grant after replacement. Concurrent attempts still produce at most one successful consumption.

The admission reservation also records the process generation captured by the trusted match allocation. A grant cannot be moved to a replacement process merely by requesting a fresh token from the same allocation.

## Status and failure behavior

- 200: admission reservation consumed and committed.
- 401: missing/invalid process credential, invalid grant, or invalid timestamp.
- 403: grant belongs to another server instance.
- 409: replayed process nonce, already-consumed grant, or stale process generation.
- 503: credential lookup, nonce store, verifier or admission store unavailable; fail closed.

Responses include `Cache-Control: no-store` and do not return the signed token.

## Migrations

- `022_server_process_credentials.sql` adds process generation and active admission credential digest to the server registry.
- `023_bind_admission_to_server_process_generation.sql` records the generation on match allocations and admission reservations.

Existing rows receive generation 0 and are not eligible for newly issued process-bound grants. New server provisioning starts at generation 1. A legacy generation-0 server can be enrolled through the trusted orchestrator rotation endpoint only after it is offline, reports zero players, and has no live allocations or reservations.

## Test coverage

The automated tests cover:
- process credential digest-only storage;
- heartbeat rejection after process-generation rotation;
- rotation increments generation and invalidates the previous credential;
- rotation is rejected for active/busy servers and servers with live allocations or reservations;
- retrying a lost rotation response with the same candidate and expected generation returns the same credential/generation;
- a conflicting candidate or stale expected generation is rejected;
- process-authenticated redemption and nonce replay handling;
- stale grant generation rejection;
- grant generation in ES256 signing/verification;
- allocation and reservation generation persistence;
- PostgreSQL generation comparison during consumption;
- atomic one-time grant redemption and PostgreSQL backup/restore.

CI against disposable PostgreSQL 19 does not prove production secret delivery, TLS/network deployment, a real Dedicated Server process, or Unreal Engine integration.

## Remaining work

- The provider-neutral secret delivery/start/readiness workflow is implemented in `docs/architecture/036-dedicated-server-process-bootstrap.md`; it uses the existing encrypted registration outbox and a trusted adapter contract.
- A concrete provider secret-manager adapter and the Unreal Dedicated Server's private admission/heartbeat client are not included yet. The current backend route does not itself deliver secrets to a provider or UE process.
- Verify the lifecycle with a real server process, including restart, stale process and concurrent join tests.
- Configure production TLS/private networking, monitoring, audit retention and secret rotation/revocation.
