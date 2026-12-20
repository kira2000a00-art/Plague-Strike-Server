# 014 — PSZ session token rotation and reuse detection

## Implemented foundation

- Session credentials remain opaque 256-bit random values; only SHA-256 digests are persisted.
- Rotation creates a replacement token and atomically marks the previous digest consumed.
- A PostgreSQL token-history table retains digests, issue timestamps, consumption timestamps, and replacement links.
- A consumed token presented again is treated as possible credential reuse and revokes the associated session.
- The active session row and token-history row are changed in one PostgreSQL transaction.
- Concurrent rotations are serialized by row locks; only one request can replace a given active token.
- Cookie parsing rejects malformed percent-encoding instead of throwing out of the authenticator.

## Operational behavior

1. The client submits its current session token to the trusted rotation operation.
2. The service checks the active session and creates a new random token.
3. PostgreSQL locks the session and active token-history row.
4. The old token digest is marked consumed and linked to the replacement digest.
5. The session's active digest is replaced in the same transaction.
6. The raw replacement token is returned once; it is never written to PostgreSQL or logs.
7. If an already-consumed digest is presented later, the session is revoked. The user must authenticate again through a trusted provider login flow.

## Deployment and client requirements

- The caller must deliver the replacement token securely and atomically persist it on the client. If the response is lost after commit, the client may need to sign in again.
- Cookie clients must replace the cookie in the same response that completes rotation, with Secure, HttpOnly, SameSite, Path=/, and no Domain for a __Host- cookie.
- Native clients must replace the credential in OS-protected storage.
- Rotation endpoints must be HTTPS-only, rate-limited, and protected against CSRF for cookie transport.
- Do not retry a failed rotation with the old token without first determining whether the first request committed; presenting a consumed token is intentionally treated as reuse.
- Retain token history only as long as needed for the session's security/audit window. Expired session cleanup cascades to its token history.

## Explicitly not implemented

- A public HTTP rotation endpoint or framework-specific route wiring.
- Client-side cookie/Bearer replacement code.
- Provider login, Steam/EOS live authentication, account registration, or recovery flows.
- Device/session management UI, logout-all, MFA, or production deployment.
- A production incident-notification pipeline for token-reuse events.

This is a tested backend component contract, not a deployed authentication service. Reuse-triggered revocation is a security response, not proof that an attacker was present; operational logs should record a redacted security event without storing token values.
