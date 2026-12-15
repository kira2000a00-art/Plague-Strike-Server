# Research 035 — Reservation Issue Gateway Contract Correction

**Project:** Plague-Strike Zombie (PSZ)  
**Status:** source-backed architecture correction; documentation only  
**Branch / PR:** `research/steamworks-backend-scope-audit`, PR #5  
**Date:** 15 December 2026  
**Source baseline inspected:** `main` at `a246743d35d1a2980082606da75fc362c0bdba3b`  
**Architecture document updated:** `docs/architecture/007-authenticated-reservation-issue-gateway.md`

## 1. Executive summary

Research 034 identified a mismatch between architecture document 007 and the current implementation.

The old document said that the reservation resolver validates an opaque PSZ player session through a Steam/EOS adapter. The source does something different:

- the gateway authenticates a **calling backend service** using HMAC, timestamp, nonce and the `reservation:issue` permission;
- the trusted resolver parses a request containing exactly `provider` and `platformProof`;
- a Steam/EOS platform verifier validates that proof and returns the provider subject;
- the backend account store maps the verified provider subject to an existing canonical PSZ account;
- the backend allocation store loads an active allocation for that account;
- the reservation issuer creates a signed admission grant bound to that identity and allocation.

The HMAC service principal is not the player. The current resolver does not validate an opaque PSZ session and does not bind the resolved player to a session. The architecture document has been corrected to state the implemented contract and its limits.

## 2. Source inspected

The audit reviewed the following source and test files on `main`:

- `src/reservation-issue-gateway.ts`
- `src/reservation-issue-gateway.test.ts`
- `src/service-request-auth.ts`
- `src/service-request-auth.test.ts`
- `src/trusted-reservation-command.ts`
- `src/trusted-reservation-command.test.ts`
- `src/reservation-issuer.ts`
- `src/reservation-issuer.test.ts`
- `src/postgres-match-allocation-store.ts`
- `src/postgres-api-runtime.ts`
- `src/api-http-application.ts`
- `src/session-service.ts`
- `src/steam-auth-service.ts`
- `docs/architecture/007-authenticated-reservation-issue-gateway.md`

The implementation details below are based on those files, not on the previous architecture prose.

## 3. Actual trust chain

### 3.1 Backend service authentication

`createReservationIssueGateway` calls the configured service authenticator with required permission `reservation:issue` before invoking the resolver.

The HMAC authenticator validates:
- key ID against server-configured keys;
- timestamp within configured clock skew;
- signature over method, exact request target, timestamp, nonce and body digest;
- required permission from server-side key configuration;
- nonce uniqueness using the configured shared nonce store.

On success, the authenticator creates a service principal from configured `principalId` and permissions. The caller cannot set its own principal ID or permission list.

### 3.2 Player identity resolution

`createTrustedReservationCommandResolver` currently accepts a body with exactly:
- `provider`: `steam` or `eos`;
- `platformProof`: provider-issued proof.

It rejects extra fields, malformed/oversized bodies and invalid UTF-8. It does not accept client-supplied account, match, server or allocation IDs.

The resolver then:
1. selects a configured verifier for the provider;
2. verifies the proof;
3. uses only the provider subject returned by the verifier;
4. finds an existing PSZ account linked to that verified provider subject;
5. loads an active allocation for the canonical account;
6. returns an identity/allocation command for the issuer.

The resolver's service-principal parameter is currently unused. It does not validate a PSZ opaque session and does not prove that the player has an active PSZ session.

### 3.3 Grant issuance

`createReservationIssuer` creates claims containing canonical account ID, provider and provider subject, allocation match/server identifiers, reservation ID, grant ID, issuer/audience, times and protocol version. It signs the grant and persists the corresponding reservation before returning the token.

The allocation passed to it must be from a trusted allocator. The issuer itself does not prove that the server is ready or healthy.

## 4. Test coverage and its boundary

The current tests establish component-level behavior:
- gateway rejects invalid HMAC before calling the resolver;
- gateway fails closed when resolver execution fails;
- resolver uses only a verified Steam/EOS subject;
- resolver rejects extra account/match/server fields;
- resolver rejects invalid provider proof, missing account link and missing allocation;
- issuer binds grant claims to the supplied identity and allocation and does not return a token on allocation-request conflict.

However, the tests are separate component tests. They do not compose the real gateway, real resolver, real PostgreSQL stores and real signer into an HTTP/runtime route. One gateway test uses a placeholder JSON body containing a `session` field with a stub resolver; that test is not evidence that the production resolver supports session authentication.

## 5. Confirmed integration gaps

1. **No HTTP route:** no production HTTP route mounts `createReservationIssueGateway`.
2. **No runtime composition:** `createPostgresApiRuntime` does not instantiate the HMAC authenticator, trusted resolver, reservation issuer, admission signer or admission store.
3. **No player-session binding:** current resolver uses platform proof, not the PSZ session service. A future session-authenticated design must explicitly authenticate the session and derive account ID from it.
4. **No server readiness contract:** `PostgresMatchAllocationStore.findActiveAllocation` selects the latest unexpired allocation row with status `allocated`. It does not independently validate server readiness, process generation/fencing, roster membership, protocol compatibility or provider resource health.
5. **No live provider verification established:** interfaces and tests do not prove that production Steam/EOS credentials, provider calls or production configuration exist.
6. **No Dedicated Server redemption integration:** this gateway does not implement the server-side admission grant redemption endpoint or UE 5.8 integration.

## 6. Architecture correction applied

Updated `docs/architecture/007-authenticated-reservation-issue-gateway.md` on the Research branch.

The revised document now:
- distinguishes backend service principal, platform identity, canonical PSZ account, allocation and admission grant;
- documents the exact current request body and resolver behavior;
- explicitly states that the current flow is not PSZ-session-authenticated;
- states that the gateway is not mounted in the production API runtime;
- documents deployment prerequisites and security invariants;
- prohibits exposing the internal gateway directly to untrusted game clients.

The correction is descriptive, not a redesign. It does not silently change source behavior.

## 7. Required engineering decision before runtime work

Before a reservation route is implemented, the project must explicitly choose one of these models:

**A. Session-authenticated player flow:** the player first authenticates with PSZ and presents a PSZ session to a player-facing endpoint. The backend derives the canonical account from the authenticated session, then obtains trusted allocation state. External platform proof is not accepted as a substitute for the PSZ session.

**B. Platform-proof flow through a trusted backend service:** a trusted backend service receives/verifies platform proof and calls the internal gateway. This requires a strict service-principal boundary, explicit proof forwarding policy, replay/attempt binding, privacy controls and rate limits. The game client must never possess the HMAC service credential or call the internal gateway as a trusted service.

Do not combine the two models implicitly. A route contract, account-linking behavior, retries and security tests must be designed for the chosen model.

## 8. Recommended next implementation sequence

1. Decide whether player admission issuance is session-authenticated (recommended default for a PSZ account session) or platform-proof-based through a trusted backend.
2. Define the player-facing API contract and internal service-to-service contract separately.
3. Define account binding, allocation readiness, server process generation and fencing.
4. Define issuance idempotency and connection-attempt binding.
5. Add integration tests composing the real resolver/gateway/issuer and PostgreSQL persistence.
6. Only then mount the route into `createPostgresApiRuntime`.
7. Implement a separate private Dedicated Server redemption path with its own workload identity; do not reuse player sessions or heartbeat credentials.
8. Validate the full path with an actual UE 5.8 Dedicated Server prototype before provider selection or production deployment.

## 9. Change scope and verification

**Changed:** documentation only:
- corrected `docs/architecture/007-authenticated-reservation-issue-gateway.md`;
- added this Research 035 record.

**Not changed:** TypeScript runtime, tests, SQL migrations, environment variables, secrets, HTTP routes, provider accounts, cloud resources, UE project/build or production deployment.

This document is a source-backed architecture correction, not a security certification or proof of production readiness.
