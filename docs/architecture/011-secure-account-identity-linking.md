# Secure account identity linking

## Purpose

This module links a newly verified Steam/EOS identity to the canonical PSZ
account belonging to the currently authenticated PSZ session. It does not
create accounts, merge accounts, transfer an identity, or expose an HTTP route.

## Flow

1. An HTTP/controller adapter authenticates the existing PSZ session.
2. The adapter derives `accountId` from that session and derives a SHA-256
   binding hash from a high-entropy server-side session identifier. Neither
   value may be accepted from client JSON.
3. `start()` persists a random, single-use challenge token hash with account,
   session binding, and a short expiry (default five minutes).
4. For Steam, the response includes a challenge-specific ticket identity
   `psz-link-<challenge UUID>`. The game client must create its Web API ticket
   with this exact identity string.
5. `finish()` verifies the platform proof. For Steam, it passes the challenge
   identity to the Steam verifier; the verifier accepts only a ticket minted
   with that identity. For EOS, a future verifier must provide equivalent
   challenge-bound proof semantics before EOS linking is enabled.
6. PostgreSQL locks and validates the pending challenge, then inserts the
   provider identity, consumes the challenge, and writes an audit event in one
   transaction. Unique constraints prevent one external identity from being
   attached to multiple PSZ accounts and prevent multiple accounts for the same
   provider from being attached to one PSZ account.

## Security properties

- The existing PSZ session is required in addition to external platform proof.
- Challenge token is random and only its SHA-256 digest is stored.
- Challenge is bound to account and authenticated session, expires, and can be
  consumed only once.
- Steam proof uses a per-challenge Web API ticket identity.
- Provider subject comes only from the verified provider response.
- Identity conflicts fail closed; no reassignment or account merge occurs.
- Link insertion, challenge consumption, and audit event are atomic.

## Deployment and limitations

- Migration order is 001 through 006.
- The HTTP/session adapter, CSRF/origin policy for browser sessions, rate
  limiting, expired-challenge cleanup, account recovery policy, and alerting
  are not implemented here.
- A trusted adapter must compute the session binding hash from a server-side
  session secret; it must not accept the hash from request JSON.
- Steam ticket identity is challenge-specific; the client integration must
  call `GetAuthTicketForWebApi("psz-link-<challenge UUID>")` and wait for its
  callback before sending the ticket.
- EOS linking remains disabled until a concrete EOS Connect verifier proves
  challenge binding and product identity. An unverified EOS subject must never
  be accepted.
- Unlinking is deliberately not implemented. It requires recovery safeguards
  and a policy ensuring an account cannot be left without a usable login method.
- No live Steam API call or UE client integration is claimed by these tests.
