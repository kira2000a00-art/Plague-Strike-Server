# 018 — Unified HTTP application router

## Routes

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/health/live` | Process liveness only; does not claim database readiness |
| POST | `/v1/auth/steam` | Steam proof verification, canonical PSZ account creation/resolution, session issuance |
| POST | `/v1/session/extend` | Extend the current session |
| POST | `/v1/session/rotate` | Rotate the opaque session token |
| POST | `/v1/session/revoke` | Revoke the current session |
| GET | `/v1/session/csrf` | Issue a session-bound CSRF token to same-origin cookie clients |
| POST | `/v1/account-links/challenges` | Start a platform identity-link challenge |
| POST | `/v1/account-links/challenges/:id/complete` | Verify proof and complete identity linking |

The Fetch API router delegates each route family to the existing independently tested handlers. It does not duplicate their validation rules.

## CSRF

The stateless CSRF token is an HMAC-SHA-256 of the authenticated session binding, using a separate server secret. It is not a session credential. Browser clients first call `GET /v1/session/csrf` with their session cookie and exact allowed Origin, then send the returned token in `x-psz-csrf` on cookie-authenticated POST requests. Bearer/native clients do not use cookie CSRF.

## Boundaries

- The router requires an HTTPS request URL. A hosting adapter behind TLS termination must construct Fetch Requests with the configured public HTTPS origin; do not trust an arbitrary Host or forwarded-proto header.
- `/health/live` is liveness only. A separate readiness check must validate PostgreSQL and required provider configuration before deployment.
- The router is an application handler, not a deployed listener. Hosting must provide TLS, trusted client metadata, secrets, PostgreSQL pool, and the concrete handlers.
- Steam is the only account-link provider enabled until an EOS Connect verifier is implemented and tested.
