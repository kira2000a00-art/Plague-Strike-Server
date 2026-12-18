# Community Agent v2 Enrollment Protocol and Proof-of-Possession Design

**Status:** Proposed protocol contract for review; not implemented.
**Depends on:** approved installation topology (audit 069), identity/storage/recovery requirements (audit 079).
**Target:** one Agent installation per VPS/host; one installation manages zero or more child `communityServerId` records.
**No implementation claim:** no API, database, Go client, cryptographic verification, tests or deployment changed in this audit.

## 1. Decision summary

Use **DPoP (RFC 9449)** for installation-key proof on HTTPS Agent requests, with **ES256 / P-256** as the required interoperable signing profile. RFC 9449 requires support for ES256 and defines the DPoP proof JWT, including request method/URI, issue time, unique proof ID, optional server nonce and access-token hash. The installation private key remains Agent-side; Backend binds the issued installation credential to the public-key thumbprint.

Do not invent a bespoke JWT format or call a plain bearer token proof-of-possession. Do not treat a valid DPoP proof as authorization: it proves possession of a key, while Backend must independently authenticate the installation, check credential/key status, verify owner relationship and authorize the named child server.

Official references:
- RFC 9449, OAuth 2.0 Demonstrating Proof of Possession (DPoP): https://www.rfc-editor.org/rfc/rfc9449.html
- RFC 8032, EdDSA (reviewed but not selected for this DPoP profile): https://www.rfc-editor.org/rfc/rfc8032.html
- RFC 8785, JSON Canonicalization Scheme (only if a future body-hash extension is required): https://www.rfc-editor.org/rfc/rfc8785.html

## 2. Why ES256 / DPoP

RFC 9449 defines DPoP as an application-layer proof that the client possesses the private key corresponding to the public key carried in the proof. Its standard claims bind the proof to an HTTP method and target URI, a timestamp, a unique identifier, and optionally a server-provided nonce and access-token hash. The RFC requires ES256 support.

For this project this gives:
- a documented HTTP proof format instead of custom signature serialization;
- a public-key thumbprint suitable for binding an installation access credential;
- unique proof IDs and bounded proof age;
- nonce-based server freshness and replay controls;
- standard request method and URI binding.

The selection is a protocol design recommendation, not evidence that the current Go client or Backend supports DPoP. The reviewed Go module does not.

### 2.1 Key profile

- Algorithm: ES256.
- Curve: P-256.
- JWK public key: `kty=EC`, `crv=P-256`, public coordinates `x` and `y`; never include private parameter `d`.
- Private key: generated on the VPS by a cryptographically secure source and stored only in the Agent's protected local identity store.
- Key identifier: derive a stable key thumbprint using the JWK thumbprint rules; do not accept a caller-selected arbitrary key ID as proof of identity.
- Backend algorithm policy: explicit allowlist; reject `none`, symmetric algorithms, unexpected curves, private JWK members and algorithm/key-type mismatches.

Do not use the Ed25519 RFC 8032 key format in the same DPoP profile unless a separately reviewed DPoP algorithm profile and cross-language interoperability test suite are approved. RFC 8032 is a valid signature standard, but choosing it does not automatically make a custom HTTP proof format DPoP-compatible.

## 3. Enrollment v2 message flow

The route names below are proposed contract names, not implemented endpoints. They must be finalized with the Backend API versioning plan.

### Phase A — owner creates a one-time pairing challenge

1. Owner authenticates to Backend using the normal owner session.
2. Backend creates a pairing challenge bound to the authenticated account, with a random one-time pairing secret, challenge ID, expiry and state.
3. Existing source config defaults pairing lifetime to 600 seconds; keep the value configurable and enforce expiry using database time.
4. Backend stores only a digest of the pairing secret. The plaintext secret is shown once to the owner for entry into the VPS setup flow.
5. Pairing secret is a short-lived enrollment capability only. It does not become the Agent's long-term credential and does not authorize child server operations.

Owner/account identity must come from the authenticated session and persisted challenge row, never from request JSON.

### Phase B — Agent creates and durably stores pending identity

Before the first network request, Agent:
1. Generates a random UUID `installationId`.
2. Generates a P-256 key pair locally.
3. Generates a client-side installation access credential using the existing high-entropy token-generation policy, with a new installation-scoped token prefix/version if needed.
4. Generates a UUID `enrollmentIdempotencyKey`.
5. Persists the private key, public-key thumbprint, installation ID, exact pairing secret, generated access credential, idempotency key, Backend origin and protocol version in a durable pending-enrollment record.
6. Fsyncs/commits the pending record before sending any request.

The private key and access credential must be protected at rest under the separate secure-storage design in audit 079. Never log the pending record or its secrets.

### Phase C — DPoP nonce and enrollment request

Proposed request:

`POST /v2/community-agent/installations/enroll`

JSON body fields:
- `protocolVersion`: integer 2;
- `installationId`: UUID;
- `pairingCode`: one-time pairing secret;
- `enrollmentIdempotencyKey`: UUID;
- `agentCredential`: client-generated installation credential.

DPoP header:
- `typ`: `dpop+jwt`;
- `alg`: `ES256`;
- `jwk`: public P-256 JWK only.

DPoP claims:
- `jti`: fresh unpredictable unique proof identifier for every HTTP attempt;
- `htm`: exact HTTP method (`POST`);
- `htu`: canonical target URI according to RFC 9449 processing;
- `iat`: proof creation time;
- `nonce`: server-issued nonce when required by Backend.

The first request may receive the RFC 9449 nonce challenge. Agent must persist/reuse the same enrollment body and idempotency tuple, obtain/use the returned nonce, create a fresh DPoP proof with a new `jti`, and retry. Do not reuse a DPoP proof JWT on retry.

The DPoP public JWK establishes which public key is being proven. Backend computes its thumbprint and stores it in the idempotency binding. The one-time pairing challenge binds the installation to the owner account.

### Phase D — successful response

Backend response should contain only non-secret identifiers and negotiated parameters:
- `installationId`;
- `installationCredentialId`;
- `keyThumbprint`;
- `protocolVersion`;
- `heartbeatIntervalSeconds`;
- optional server time / next nonce metadata.

Do not return the plaintext Agent credential: it was generated and persisted by the Agent before the request. Do not return private key material.

Agent verifies that the response matches its pending installation ID and public-key thumbprint, then atomically promotes pending state to enrolled state. Only after durable promotion may normal heartbeat/poll operations begin. Pairing secret is removed from pending state after success is durably recorded.

## 4. Enrollment idempotency and lost-response contract

The idempotency binding must include, at minimum:
- authenticated pairing challenge ID and stored pairing-code digest;
- installation ID;
- enrollment idempotency key;
- public-key thumbprint;
- digest of the client-generated installation credential;
- protocol version and immutable enrollment request fingerprint.

Required behavior:
- same idempotency key + exact same binding: return the original installation/credential identifiers;
- same key + changed installation ID, key thumbprint, pairing challenge, credential digest or protocol version: conflict;
- same consumed pairing challenge + a different idempotency key: reject; never create a second installation;
- revoked/superseded installation: do not silently reactivate through an old idempotency retry;
- concurrent exact retries: serialize and produce one installation;
- HTTP response lost after database commit: retry exact enrollment tuple with a fresh DPoP proof and recover the original result;
- local pending state lost: Backend cannot reconstruct plaintext credential/private key; owner revokes old installation and starts a new pairing flow.

The DPoP `jti` is per HTTP attempt and is not the enrollment idempotency key. These serve different purposes:
- DPoP `jti`: reject replay of a signed HTTP proof;
- enrollment idempotency key: recover the logical enrollment operation after uncertain network/commit outcomes.

## 5. Routine Agent request authentication

After enrollment, every Agent HTTPS request carries:
- `Authorization: DPoP <installation-access-token>`;
- `DPoP: <fresh signed proof JWT>`.

The DPoP proof includes the RFC-defined method, URI, issue time, unique ID, and `ath` hash binding to the access token. Backend may require a server nonce on every request or use a documented nonce policy; the policy must be consistent across replicas and survive load balancing.

For every heartbeat, poll, ACK and result request:
1. Verify HTTPS termination/trusted proxy configuration.
2. Parse DPoP JWT strictly and reject unsupported/weak algorithms, malformed JWKs and private JWK members.
3. Verify signature using the presented public key.
4. Verify `htm`, `htu`, `iat`, nonce policy and access-token hash.
5. Verify key thumbprint matches the active key bound to the installation credential.
6. Atomically reject a previously accepted `jti` within the allowed proof-validity window. Store only a digest or bounded identifier, with TTL covering the entire acceptance window plus clock skew.
7. Authenticate the installation credential digest and confirm credential, installation and key are active.
8. Validate explicit `communityServerId` and confirm it is currently attached to this installation.
9. Apply process-generation, command-state, ownership and operation-specific checks.
10. Write state/audit changes transactionally.

A valid DPoP proof is not an owner session and cannot create, attach, detach, transfer or delete child servers. Those operations remain owner-session authorized.

### 5.1 Child scope

Every Agent operation must name exactly one child `communityServerId` in its route or validated request body. Backend must check the installation-to-child relationship inside the Store transaction, not merely in an earlier HTTP check.

Do not infer child scope from the access token. One installation credential may cover several child instances, but the authorization decision is always child-specific. Process generation and command journal remain per child.

### 5.2 Request body integrity

Base RFC 9449 DPoP binds the proof to the HTTP method and URI and to the access token when present; it does **not** automatically sign the complete HTTP request body.

For the current HTTPS design, TLS protects request-body integrity in transit, and Backend must validate all body fields and child ownership. If a future threat model requires cryptographic body binding beyond TLS, define a versioned extension claim containing a SHA-256 hash of RFC 8785-canonicalized request JSON (or use a separately specified detached-signature profile). Do not claim that standard DPoP alone signs the JSON body. Do not add a custom body-hash claim without cross-language test vectors and an explicit protocol version.

## 6. Nonce and replay policy

- Nonces are generated by Backend using a cryptographically secure random source and have bounded lifetime.
- Nonce is opaque to Agent; Agent returns it unchanged in the DPoP proof.
- Backend stores a hash of nonce plus issue/expiry/consumption metadata; do not log plaintext nonce.
- Nonce consumption and enrollment challenge redemption must be atomic with the enrollment transaction, or otherwise use a safe state transition that cannot permit two successful redemptions.
- Each accepted `jti` is single-use within the DPoP acceptance window. Enforce uniqueness across all Backend replicas using a shared authoritative store (PostgreSQL or a carefully specified Redis design); process-local memory is insufficient in a multi-replica Backend.
- Bound proof age and permitted clock skew. A server nonce should be the primary freshness control where VPS clock accuracy cannot be assumed.
- Rate-limit invalid signatures, unknown key thumbprints, stale proofs, replayed `jti` values, nonce requests and pairing failures.
- Never let a nonce or proof replay failure fall back to bearer-only authentication.

The replay store must be bounded and cleaned safely. Define TTL from the maximum accepted proof age plus clock-skew allowance; do not guess an arbitrary TTL independently in each service.

## 7. Key and credential lifecycle

Keep these entities distinct:
- installation identity (`installationId`);
- public/private key pair and key lifecycle;
- installation access credential and credential lifecycle;
- child server records and attachment lifecycle;
- owner account and owner authorization.

Key rotation:
1. Owner authorizes rotation through an authenticated Backend session and explicit confirmation.
2. Backend issues a short-lived, one-time rotation challenge/nonce.
3. Agent signs the rotation proof with the currently active private key and presents the proposed new public key.
4. Backend verifies old-key possession and owner authorization, then atomically records the new key and fences the old key according to the chosen cutover policy.
5. Agent persists new key state before switching normal requests.
6. Lost-response retry is idempotent and returns the same rotation result only for the exact old/new key binding.
7. If old private key is unavailable, do not bypass proof with installation ID; use owner revoke/re-pair recovery.

Credential rotation is separate from key rotation. A new bearer token must be bound to the active key thumbprint. Revocation of an installation credential/key fences all child requests for that installation but does not delete owner-visible child server records.

The overlap policy (immediate cutover vs bounded dual-key transition) remains an explicit product/security decision. Default recommendation: short, server-enforced overlap only when required for safe Agent persistence; both keys must be individually identified and audited, and old key must have a hard expiry. Never allow indefinite dual-active keys.

## 8. Failure and error contract

Use stable machine-readable error codes and avoid returning secrets or cryptographic internals:
- `DPOP_NONCE_REQUIRED` — provide a fresh nonce challenge;
- `DPOP_PROOF_INVALID` — invalid signature/claims/key profile;
- `DPOP_PROOF_REPLAYED` — proof identifier already consumed;
- `INSTALLATION_REVOKED` — installation or credential is fenced;
- `ENROLLMENT_EXPIRED` — pairing challenge expired or revoked;
- `ENROLLMENT_CONFLICT` — idempotency key reused with changed binding;
- `CHILD_SERVER_NOT_ATTACHED` — child does not belong to authenticated installation;
- `PROTOCOL_VERSION_UNSUPPORTED` — unsupported version.

Do not reveal whether an arbitrary pairing code belongs to a particular owner. Avoid detailed signature parser errors in public responses; log only a safe reason code and request correlation ID. Never log DPoP JWTs, Authorization values, pairing codes, private keys or nonce plaintext.

## 9. PostgreSQL and distributed transaction implications

This design requires new persistent records for installation identity, public-key versions/status, installation credentials, nonce/replay tracking, and explicit child attachment. This is design only; no migration is authored here.

Before schema work:
- reconcile migration history and actual target `schema_migrations` ledgers (audit 072 remains a blocker);
- decide whether replay/nonce state belongs in PostgreSQL or Redis and define failure behavior if that store is unavailable;
- define unique constraints for active installation key, credential binding, consumed nonce and DPoP `jti`;
- define idempotency records that bind the full immutable enrollment fingerprint;
- define installation-first lock order and ensure child attachment, credential/key revocation, command operations and audit writes cannot invert locks;
- ensure all security state changes and audit records commit atomically;
- test multi-replica behavior and fail closed if replay protection is unavailable.

Redis-only replay protection must specify persistence, eviction policy, replication/failover behavior and whether a failover can re-accept a previously used proof. If that cannot be guaranteed, use PostgreSQL as the authoritative replay ledger or reject requests during replay-store uncertainty.

## 10. Required conformance tests

### Cryptographic vectors
- valid ES256 DPoP proof from Go Agent verifies in Backend;
- malformed JWK, private JWK member, wrong curve, wrong algorithm and invalid signature rejected;
- wrong `htm`, wrong `htu`, stale/future `iat`, wrong nonce and wrong `ath` rejected;
- exact URI normalization and reverse-proxy origin handling tested;
- proof `jti` replay rejected across two Backend replicas;
- all tests use deterministic published/test-only key vectors; production secrets never appear in fixtures.

### Enrollment and recovery
- owner pairing challenge binds to authenticated account;
- expired/revoked/consumed pairing challenge rejected;
- valid proof and pairing challenge create exactly one installation;
- concurrent exact enrollment retries create one installation;
- same idempotency key with changed public-key thumbprint or credential digest conflicts;
- response lost after commit, fresh DPoP proof + exact retry returns original IDs;
- same consumed pairing code with a new idempotency key cannot create another installation;
- owner A cannot enroll or attach to owner B's child;
- revoked installation/key cannot authenticate any child;
- local state loss follows owner revoke/re-pair, not secret recovery.

### Multi-child and lifecycle
- one installation can authenticate two distinct attached children;
- each command/heartbeat/result is scoped to the exact child;
- a child attached to another installation is rejected;
- detach/revoke does not delete owner server records;
- key rotation, credential rotation and revocation race safely with heartbeat/poll/ACK/result;
- nonce/jti uniqueness and cleanup work under multi-replica load;
- replay-store outage fails closed.

## 11. Implementation sequence and release gate

1. Approve this protocol profile and finalize v2 route/DTO names.
2. Implement shared Go/Backend DPoP conformance vectors before integrating enrollment.
3. Implement Backend nonce, proof verification, replay ledger and key-bound credential storage.
4. Implement Agent durable pending enrollment and protected private-key persistence.
5. Implement parent installation and child attachment schema/API only after migration history reconciliation.
6. Implement owner-authorized key/credential rotation, revoke, detach and re-pair flows.
7. Add PostgreSQL 19 integration, multi-replica replay tests, crash-point tests and CI evidence.
8. Only then connect Server Manager UI and consider VPS release.

No migration, runtime code, protocol DTO, Go module, CI workflow, database or production service was changed by this audit. No tests were run. CI success is not established.

## 12. Source references

- IETF RFC 9449 — DPoP, including proof claims, nonce handling, access-token binding and replay considerations: https://www.rfc-editor.org/rfc/rfc9449.html
- IETF RFC 8032 — EdDSA / Ed25519 (reviewed; not selected for this DPoP profile): https://www.rfc-editor.org/rfc/rfc8032.html
- IETF RFC 8785 — JSON Canonicalization Scheme (optional future body-hash extension only): https://www.rfc-editor.org/rfc/rfc8785.html
