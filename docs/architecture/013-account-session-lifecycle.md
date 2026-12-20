# 013 — PSZ account session lifecycle

## Implemented foundation

- Opaque 256-bit random session credentials with a fixed `pszs_` prefix.
- Only SHA-256 token digests are persisted; raw tokens are returned once at issuance.
- PostgreSQL store supports lookup, idle-expiry extension, revocation, and bounded-retention cleanup.
- Idle expiry is capped by an absolute expiry.
- The authenticator accepts exactly one credential transport: configured cookie or Bearer header.
- Account ID comes from the stored session record. A stable per-session binding value is derived with HMAC-SHA-256 and a server-only pepper for account-link challenge binding.

## Required deployment controls

- Generate and inject a unique high-entropy `bindingPepper` through a secret manager. Never commit it.
- Use HTTPS only. Cookie deployments must set `Secure; HttpOnly; SameSite=Lax` (or stricter), and use a `__Host-` cookie name with Path=/ and no Domain.
- Keep cookie CSRF and exact Origin enforcement in the existing account-link HTTP handler.
- Native clients must store Bearer tokens in OS-protected credential storage; never log tokens.
- Rate-limit login, session issuance, extension, and revocation endpoints separately.
- Apply migration 009 before enabling the store; run cleanup from a trusted maintenance worker.
- Return generic authentication failures and redact Authorization/Cookie headers in observability.

## Explicitly not implemented

- Provider login / Steam ticket exchange endpoint and initial PSZ account registration.
- A public HTTP server or framework-specific route wiring.
- A public HTTP rotation endpoint or framework-specific route wiring (token rotation and reuse detection are documented in architecture note 014).
- Multi-device session management UI, logout-all, password recovery, MFA, and account recovery.
- Production secret management, database TLS/HA/backups, operational monitoring, and live deployment.
- EOS Connect verifier and any assertion that Steam/EOS login is production-enabled.

This module is a tested backend component contract, not a deployed authentication service. Session issuance must only be called by a trusted login flow after provider proof and canonical account resolution.
