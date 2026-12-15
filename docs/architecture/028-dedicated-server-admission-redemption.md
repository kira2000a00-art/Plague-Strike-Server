# 028 — Dedicated Server admission redemption

## Route

The PostgreSQL API runtime now registers:

`POST /internal/admission/redeem`

This is a private server-to-server endpoint. It rejects browser Origin headers and requires the same HMAC-SHA-256 request envelope used by the matchmaker, but it authorizes a separate permission:

`admission:redeem`

## Per-server service identity

Each Dedicated Server instance must have a unique HMAC secret provisioned outside the repository. Configure the API with `DEDICATED_SERVER_SERVICE_KEYS_JSON`, a JSON array of entries containing exactly:

- `keyId`: unique service key ID;
- `serverInstanceId`: exact UUID from `server_instances`;
- `secret`: at least 32 UTF-8 bytes of random secret material.

The runtime maps the authenticated service principal directly to the configured `serverInstanceId`. A server key cannot redeem grants for another server. Multiple key IDs may temporarily map to the same server instance during secret rotation. These keys are not stored in PostgreSQL or committed to Git.

## Request and flow

The signed request body contains exactly one field:

```json
{
  "token": "<ES256 Admission Grant>"
}
```

The API:

1. authenticates the HMAC request and atomically claims its nonce;
2. verifies the Admission Grant with the public key derived from the configured P-256 private key;
3. validates the grant claims and confirms `server_instance_id` equals the authenticated server principal;
4. calls the admission service, which verifies the grant again and validates issuer, audience, lifetime, player identity claims, and server/match binding;
5. atomically changes the reservation from `reserved` to `consumed` and inserts the globally unique grant ID in PostgreSQL;
6. returns `{ admitted: true, accountId, reservationId }` only after the transaction commits.

A second redemption of the same reservation/grant is rejected. Concurrent requests are serialized by PostgreSQL transaction and uniqueness constraints. Replaying the exact signed HTTP request is independently rejected by the service nonce store.

## Configuration

`DEDICATED_SERVER_SERVICE_KEYS_JSON` is optional at process startup. If it is empty, the route is registered but no Dedicated Server key can authenticate; redemption is effectively disabled. Production deployment must provision keys per actual server instance and rotate them through secret management.

The API uses the Admission Grant private key only to derive the pinned public key for verification; the same configured key pair signs grants. No public key URL or token-controlled key lookup is used.

## Test coverage

Unit tests cover valid one-time redemption, duplicate redemption, wrong-server rejection, invalid grant, malformed body, browser Origin rejection, and missing service authentication. CI also runs the complete PostgreSQL integration suite and backup/restore drill.

## Remaining work

- Provision and rotate per-server HMAC credentials through the production orchestration layer.
- Ensure the actual game server forwards the grant only to this private route and does not trust a client-side success response.
- Implement real matchmaker allocation/capacity reservation and Dedicated Server provisioning.
- Integrate the redemption call into the UE Dedicated Server and test under real concurrent joins.
- Deploy TLS/private networking, metrics, audit monitoring, alerting, and secret revocation procedures.

The HTTP redemption path is implemented and CI-tested. It is not yet deployed or integrated into an Unreal Dedicated Server build.
