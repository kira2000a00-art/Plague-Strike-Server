# 015 — Session management HTTP adapter

## Routes

All routes are HTTPS-only POST requests with no request body:

- `POST /v1/session/extend` — extends idle expiry up to the absolute session expiry.
- `POST /v1/session/rotate` — atomically replaces the session credential; presenting a consumed token later triggers the existing reuse-detection policy.
- `POST /v1/session/revoke` — revokes the current session.

## Browser cookie transport

- Uses a `__Host-psz_session` cookie by default.
- Cookie attributes: Secure, HttpOnly, Path=/, no Domain, SameSite=Lax by default (configurable to Strict).
- Cookie requests require an exact allowlisted HTTPS Origin and a successful injected CSRF verifier.
- Rotation returns the replacement token only in Set-Cookie, never in the JSON body.
- Extension refreshes cookie expiry; revocation clears it.
- The hosting framework must preserve Set-Cookie headers and must not log cookie values.

## Native Bearer transport

- Uses the existing session authenticator's Bearer transport.
- Browser Origin and CSRF checks are not required for a verified Bearer session.
- Rotation returns the new opaque token in a no-store JSON response; the native client must atomically replace it in OS-protected storage.
- Extension returns the new expiry; revocation invalidates the credential.

## Required dependencies and fail-closed behavior

The adapter requires:
- A trusted authenticator that rejects mixed Cookie and Bearer credentials.
- An application CSRF verifier bound to the authenticated session.
- An exact HTTPS Origin allowlist.
- A shared, atomic rate limiter.
- The session service and PostgreSQL-backed store.

If authentication, CSRF verification, rate limiting, or session operations fail, the handler fails closed. Responses are marked no-store and do not include session tokens except the intentional native Bearer rotation response.

## Explicit limitations

- This is a framework-neutral handler; it is not mounted on a running public HTTP server.
- A concrete CSRF token issuance/verification implementation is not supplied here; the application must inject it.
- A shared PostgreSQL session rate limiter and production route wiring remain separate deployment tasks.
- No provider login, Steam/EOS authentication, registration, account recovery, device list, or logout-all is implemented.
- Client applications still need to call these routes and securely replace their stored credentials.

This component is an integration-ready adapter contract, not a deployed authentication service.
