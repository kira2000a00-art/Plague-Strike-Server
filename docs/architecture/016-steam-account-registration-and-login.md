# 016 — Steam account registration and login

## Flow

1. The client obtains a Steam Web API authentication ticket using the configured Web API identity string.
2. The client sends only `platformProof` (the hex ticket) to `POST /v1/auth/steam`.
3. The backend verifies the ticket with Valve using the server-only Publisher API key and configured Steam AppID.
4. The backend uses only the SteamID returned by Valve.
5. PostgreSQL atomically finds the existing Steam-linked PSZ account or creates a canonical account and Steam identity row.
6. The session service issues an opaque PSZ session.

The client cannot submit a SteamID, PSZ account ID, or account creation flag.

## HTTP transport

- Browser requests with an allowlisted HTTPS Origin receive a Secure, HttpOnly, Path=/, SameSite=Lax `__Host-psz_session` cookie. The token is not included in JSON.
- Native requests without an Origin receive a Bearer token in a `Cache-Control: no-store` JSON response. Native clients must store it in OS-protected storage and replace it atomically after rotation.
- Existing Cookie or Authorization credentials are rejected; login does not silently switch an existing authenticated session.
- Cross-site Fetch Metadata and untrusted Origins are rejected.
- The handler requires a shared atomic rate limiter. Its implementation must derive client keys from trusted proxy/runtime metadata, never arbitrary forwarded headers.

## Database

Migration 011 creates the canonical `accounts` table, backfills account IDs already referenced by identity/session/allocation/admission data, and adds account foreign keys to platform identities and sessions. Steam identity uniqueness is enforced by the existing `(provider, provider_subject)` primary key and account/provider unique constraint.

Concurrent first logins for the same SteamID converge on one account; losing requests resolve the winning account after the unique-key conflict.

## Configuration required before deployment

- Actual Steam AppID for Plague-Strike Zombie.
- Steam Publisher Web API key stored in server-side secret management.
- Steam Web API ticket identity string configured identically in client and backend.
- Session binding pepper and database connection settings.
- Exact HTTPS browser Origin allowlist.
- `PostgresSteamAuthRateLimiter` migration 012, a unique rate-limit pepper, and trusted proxy configuration.
- Framework route mounting and TLS termination.

No production Steam API call is claimed: the verifier is covered by mocked provider-response tests. No real Steam AppID or Publisher key is committed. This is a backend component, not a deployed production login service.

## Not included

- EOS Connect login (separate verifier and account identity flow).
- Account recovery, unlinking, MFA, bans, parental/age policy, and support workflows.
- Game client integration or Steamworks SDK calls.
