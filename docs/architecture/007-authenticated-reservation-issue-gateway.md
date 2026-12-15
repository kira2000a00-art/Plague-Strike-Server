# Authenticated reservation issue gateway

## Purpose

`createReservationIssueGateway` is composed into the PostgreSQL API runtime and exposed at the private route `POST /internal/reservations`.

## Request contract

The JSON request body contains exactly these two fields:

- `provider`: currently `steam` only in the runtime.
- `platformProof`: raw Steam Web API ticket encoded as hexadecimal text.

The matchmaker signs the exact method, origin-form path (including query when present), timestamp, nonce, and raw body digest using HMAC-SHA-256. The API requires the configured key ID and the `reservation:issue` permission. The nonce is claimed in shared PostgreSQL storage before identity resolution. Requests with a browser `Origin` header are rejected.

## Trusted resolution

After service authentication succeeds:

1. The Steam verifier calls the fixed Steam Publisher Web API endpoint with the server-only Publisher API key and configured AppID.
2. The verified SteamID is resolved through `account_platform_identities` to an existing canonical PSZ account.
3. The active allocation is loaded from `match_allocations` and joined to `server_instances`.
4. The allocation is returned only if it is unexpired, its server status is eligible, and the server heartbeat is newer than the configured freshness threshold.
5. The reservation issuer signs and persists the grant before returning it to the matchmaker.

The request body does not accept account IDs, match IDs, server IDs, or allocation IDs. EOS is deliberately not enabled in the runtime until its verifier exists.

## Deployment boundary

The route is private by protocol, not by a browser-facing access token. Deploy it behind a private network boundary and configure a unique high-entropy matchmaker HMAC secret. The API does not expose this route through CORS. Apply migrations 001–015 before startup and provide the admission ES256 private key plus a separate 32-byte AES-256-GCM token-encryption key through secret management.

This route does not implement matchmaking queueing, server capacity reservation, server provisioning, or Dedicated Server redemption. The current CI verifies the code path with test doubles; it does not contact live Steam or a production database.
