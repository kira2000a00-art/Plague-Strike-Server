# Secure account identity linking

> **Status update:** This document records the original Steam/EOS-only linking stage. Its historical statements that Apple/Google linking and unlinking were not implemented have been superseded. The current backend supports Steam linking, conditional Apple/Google linking, authenticated linked-identity listing, and fresh-proof unlink with last-usable-login protection and audit. See [036](036-cross-platform-identity-and-mobile-login.md) and [039](039-native-mobile-auth-and-identity-link-client-contract.md) for the current contract and implementation status.

## Purpose

This module links a newly verified Steam/EOS identity to the canonical PSZ
account belonging to the currently authenticated PSZ session. It does not
create accounts, merge accounts, or transfer an identity.

## Flow

1. An HTTP/controller adapter authenticates the existing PSZ session.
2. The adapter derives `accountId` from that session and derives a SHA-256
   binding hash from a high-entropy server-side session identifier. Neither
   value may be accepted from client JSON.
3. `start()` persists a random, single-use challenge token hash with account,
   session binding, selected provider, and a short expiry (default five minutes).
4. For Steam, the response includes a challenge-specific ticket identity
   `psz-link-<challenge UUID>`. The game client must create its Web API ticket
   with this exact identity string.
5. `finish()` verifies the platform proof. For Steam, it passes the challenge
   identity to the Steam verifier; the verifier accepts only a ticket minted
   with that identity. For EOS, a future verifier must provide equivalent
   challenge-bound proof semantics before EOS linking is enabled.
6. PostgreSQL locks and validates the pending challenge, including its original
   provider selection, then inserts the
   provider identity, consumes the challenge, and writes an audit event in one
   transaction. Unique constraints prevent one external identity from being
   attached to multiple PSZ accounts and prevent multiple accounts for the same
   provider from being attached to one PSZ account.

## Security properties

- The existing PSZ session is required in addition to external platform proof.
- Browser cookie sessions use Origin and CSRF checks; native PC/mobile clients
  can use explicitly attached, server-verified Bearer sessions.
- Challenge token is random and only its SHA-256 digest is stored.
- Challenge is bound to account, authenticated session, and selected provider;
  it expires and can be consumed only once.
- The completion request cannot switch a Steam challenge to EOS or vice versa.
- Steam proof uses a per-challenge Web API ticket identity.
- Provider subject comes only from the verified provider response.
- Identity conflicts fail closed; no reassignment or account merge occurs.
- Link insertion, challenge consumption, and audit event are atomic.

## HTTP contract

- `POST /v1/account-links/challenges` accepts exactly `{ "provider": "steam" }` when Steam is enabled.
- `POST /v1/account-links/challenges/{challengeId}/complete` accepts exactly `provider`, `challengeToken`, and `platformProof`.
- Both routes require an authenticated session and a rate-limit allowance. Cookie sessions require an exact allowed `Origin` and successful CSRF validation. Verified Bearer sessions may omit `Origin` and do not use CSRF because credentials are explicitly attached by the native client.
- If a Bearer request includes `Origin`, it must still match the configured allowlist.
- Bodies are bounded to 16 KiB, malformed UTF-8/JSON is rejected, and responses are `no-store`.
- Provider selection is stored with the challenge and checked again inside the PostgreSQL transaction.

## Deployment and limitations

- Migration order is 001 through 008.
- `src/account-identity-link-http-handler.ts` provides a framework-neutral
  HTTP adapter. The hosting application must inject its real session
  authenticator, CSRF verifier, exact HTTPS origin allowlist, and shared atomic
  rate limiter. The authenticator must validate Bearer tokens itself, reject
  ambiguous cookie-plus-Bearer credentials, and set `transport` only after
  verifying the selected credential type. The adapter does not start a
  listener or configure cookies.
- Production rate limiting must be shared across backend instances and should
  combine account and trusted client/network dimensions. Do not trust arbitrary
  forwarding headers unless the reverse proxy strips and rewrites them.
- Expired account-link and account-unlink challenges and account-link rate-limit
  buckets are included in the bounded PostgreSQL maintenance CLI. The CLI is
  explicit and does not schedule itself; deployments must schedule
  `npm run maintenance -- --apply` from a trusted external scheduler. See
  [024](024-postgres-maintenance.md). Account recovery policy, monitoring, and alerting remain deployment
  tasks.
- A trusted adapter must return the canonical account ID and high-entropy
  session binding secret from the server-side session store; the HTTP adapter
  hashes that secret and never accepts either value from request JSON.
- Steam ticket identity is challenge-specific; the client integration must
  call `GetAuthTicketForWebApi("psz-link-<challenge UUID>")` and wait for its
  callback before sending the ticket.
- EOS linking remains disabled unless the hosting application explicitly enables
  a concrete EOS Connect verifier that proves challenge binding and product
  identity. The current repository still has no such verifier. An unverified EOS subject must never
  be accepted.
- Historical limitation at the time this note was written: unlinking was not
  implemented. It is now implemented in the current API using a separate
  provider-bound, one-use challenge and fresh provider proof. PostgreSQL
  serializes supported identity mutations per account, refuses removal of the last
  configured Steam/Apple/Google sign-in identity, and appends an audit event
  in the same transaction as deletion. A database trigger independently blocks
  direct SQL deletion of a Steam identity while any Steam-authoritative inventory
  row remains. The API DB role no longer has UPDATE on `provider_subject`; the
  supported unlink DELETE obtains its own row lock.
- No live Steam API call or UE client integration is claimed by these tests.
