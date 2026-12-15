# Authenticated reservation issue gateway

## Status and scope

This document describes the **current source-level contract** of the reservation issue gateway. It is not a claim that the gateway is exposed as an HTTP route or composed into the production API runtime.

The implementation consists of:
- `createReservationIssueGateway` in `src/reservation-issue-gateway.ts`;
- HMAC service authentication in `src/service-request-auth.ts`;
- platform-proof resolution in `src/trusted-reservation-command.ts`;
- grant/reservation creation in `src/reservation-issuer.ts`.

The current resolver authenticates a **platform proof**, not an opaque PSZ player session. Do not describe the existing implementation as session-authenticated.

## Trust principals

There are distinct principals and credentials:

1. **Calling backend service** — authenticated by HMAC request headers. The receiving backend maps the configured key ID to a service principal and server-configured permissions. The caller cannot supply its own principal ID or permissions.
2. **Player platform identity** — derived by a configured Steam or EOS proof verifier from the raw `platformProof`. The verifier must return the provider subject from the verified provider response.
3. **Canonical PSZ account** — resolved by looking up the verified provider subject in the trusted account-link store. The request cannot choose the account ID.
4. **Match allocation** — loaded by account ID from the backend allocation store. The request cannot choose the match, server or allocation IDs.
5. **Admission grant** — signed by the backend issuer and bound to the resolved account/provider subject and trusted allocation.

The HMAC service principal is **not** the player identity. A valid HMAC proves that an authorized backend service called the gateway; it does not prove that the player has an active PSZ web/API session.

## Current request contract

The resolver accepts a JSON object containing exactly two fields:

```json
{
  "provider": "steam",
  "platformProof": "<provider-issued proof>"
}
```

Supported provider values in the current resolver are `steam` and `eos`. The body is size-limited, decoded as strict UTF-8, and rejects extra fields. In particular, client-supplied `accountId`, `matchId`, `serverInstanceId` and allocation identifiers are not accepted as authority.

The resolver performs the following operations:

1. Select the configured verifier matching the requested provider.
2. Verify the platform proof. Only a verified provider subject is accepted.
3. Resolve an existing canonical PSZ account linked to that provider subject.
4. Query the trusted allocation store for an active allocation for that account.
5. Return the server-derived player identity and allocation command.

It does **not** create a PSZ account, validate an opaque PSZ session, or independently verify server process readiness.

## Gateway request flow

1. The trusted calling service constructs the exact HTTP method, request target, raw body and HMAC headers.
2. The gateway authenticates the HMAC signature, timestamp, nonce and required `reservation:issue` permission.
3. The shared nonce store atomically claims the nonce to reject replay.
4. Only after successful service authentication does the gateway invoke the resolver with the authenticated service principal and raw body.
5. The resolver verifies platform proof, resolves the linked PSZ account and loads the account's active allocation.
6. The gateway calls the internal reservation issuer.
7. Only a successful persisted issuance result is returned to the authenticated calling service. Authentication/resolution/issuance failures fail closed and do not disclose internal details.

The current resolver accepts the principal parameter but does not use it to bind the player identity to a session or a particular account. Permission to call this gateway must therefore remain restricted to a trusted backend service; do not expose this contract directly to an untrusted game client.

## Important limitations — not yet implemented

- No HTTP route currently mounts `createReservationIssueGateway`.
- `createPostgresApiRuntime` does not compose the gateway, its HMAC authenticator, the trusted resolver, the reservation issuer, or the admission signer/store.
- There is no player-session-based issuance flow in this gateway. If product policy requires a PSZ session, implement a separate explicit session-authenticated resolver/handler and derive the account exclusively from the authenticated session. Do not silently reinterpret `platformProof` as a session token.
- The allocation store returns the latest unexpired row with status `allocated`; this adapter does not establish server readiness, process generation/fencing, roster validity, protocol compatibility or provider resource health.
- The platform verifier interfaces exist, but production Steam/EOS credentials, provider calls and live verification are not established by this source contract.
- The gateway tests and resolver tests exercise their respective components separately; they do not prove a production HTTP/runtime composition.
- The admission grant's later redemption by a real UE Dedicated Server is a separate trust boundary and is not implemented by this gateway.

## Deployment requirements before exposure

Before mounting a route, define and test:
- the only permitted calling service principal(s) and their least-privilege permissions;
- HMAC key custody, rotation, revocation and key-ID overlap;
- TLS, private network policy, raw-body capture, request-size limits and rate limits;
- whether player proof or authenticated PSZ session is the intended player-authentication contract;
- allocation readiness, match roster and server process-generation/fencing checks;
- issuance idempotency, timeout/commit ambiguity and retry behavior;
- audit logging with secrets, platform tickets and admission tokens redacted.

## Security invariant

**Never treat caller-supplied account, match, server or allocation identifiers as proof of identity or authority.** The backend service principal authorizes the internal call; the platform verifier establishes the external provider subject; the account store maps that subject to a PSZ account; and trusted allocator state supplies the allocation. These checks are distinct and must remain distinct.
