# Authenticated reservation issue gateway

## Purpose

`createReservationIssueGateway` composes backend service authentication with reservation issuance. It requires the `reservation:issue` permission before it calls any identity/allocation resolver or the reservation issuer.

## Required resolver contract

The injected `resolveTrustedCommand` receives the authenticated service principal and the exact raw request body. It must:

- validate an opaque player session credential against a trusted Steam/EOS/platform authentication adapter;
- resolve the canonical PSZ account ID and provider subject from that verified session;
- load the match allocation from trusted matchmaking state;
- reject client-supplied account, match, server, or allocation identifiers as authority;
- return only a server-validated `AuthenticatedPlayerIdentity` and `TrustedMatchAllocation`.

The gateway intentionally does not parse the body or invent an identity provider. This keeps provider/session validation in an explicit adapter rather than silently treating JSON fields as authenticated identity.

## Request flow

1. HTTP adapter captures exact method, request target, raw body bytes, and HMAC headers.
2. Gateway authenticates HMAC, timestamp, nonce, and `reservation:issue` permission.
3. Only after successful service authentication does it invoke the trusted resolver.
4. The resolver verifies the player session and obtains trusted allocation.
5. The gateway calls the internal reservation issuer.
6. Only the successful result is returned to the authenticated caller.

Authentication and resolver failures fail closed. Detailed internal errors are not returned to the caller.

## Deployment boundary

This is a framework-neutral gateway function, not a deployed HTTP route. The host must still provide TLS, network policy, rate limits, raw-body capture, secret injection, and operational monitoring. The player-session resolver and matchmaking-state adapter are required integrations and are not included in this change.
