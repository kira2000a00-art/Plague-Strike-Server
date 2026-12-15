# Research 010 — Join-grant signing, replay prevention, and Unreal packet encryption

**Project:** Plague-Strike Zombie  
**Status:** Research/design only. No production protocol or dependency has been implemented or tested in UE 5.8.  
**Engine constraint:** UE 5.8 remains fixed; this document does not change it.

## Executive decision

1. Use a maintained JOSE/JWT implementation in the backend rather than writing JWT parsing or signature code.
2. Keep the backend signing private key out of every game client and dedicated-server image. Dedicated servers should verify grants with a public key or use an authenticated backend validation endpoint.
3. Treat signature verification, authorization, confidentiality, transport integrity, and replay prevention as separate controls.
4. Do not place a bearer join grant in a plaintext URL option, ordinary Unreal login field, or unauthenticated first packet.
5. Unreal Engine 5.8 documents an AES-GCM PacketHandler component. It is a more appropriate built-in packet-protection candidate than the legacy AES-ECB handler, but it does not itself establish or distribute a secure session key.
6. A grant identifier must be consumed atomically by a shared authoritative store. Local signature verification alone cannot make a token one-time.
7. Official matchmaking must fail closed when required identity, grant, replay-store, or cryptographic checks cannot be completed.

## 1. Backend JOSE/JWT library candidate

### `panva/jose`

- Repository: https://github.com/panva/jose
- License: MIT, according to the npm package metadata.
- Scope: JWS/JWE/JWT/JWK/JWKS and JOSE algorithms.
- The repository describes zero runtime dependencies and ESM distribution.
- Its security policy explicitly says it is a cryptographic/JOSE primitive, not a complete authentication or authorization system. Application code remains responsible for issuer, audience, subject, token type, required claims, maximum age, replay prevention, nonce validation, revocation, and session binding.
- Release evidence reviewed: v6.3.1 release dated 2026-12-08. Pin an exact audited version in the lockfile rather than using a floating dependency.
- Node runtime compatibility must be checked against the backend deployment target before adoption; current package documentation should be treated as authoritative at implementation time.

**Assessment:** Preferred backend candidate for issuing and verifying signed grants, subject to runtime compatibility, pinned dependency review, tests, and a strict application validation profile. Do not interpret successful `jwtVerify` as proof that a player is authorized for a particular match; validate all application claims and current reservation state separately.

## 2. Dedicated-server C++ JWT library candidate

### `Thalhammer/jwt-cpp`

- Repository: https://github.com/Thalhammer/jwt-cpp
- License: MIT.
- Header-only C++11 JWT library.
- Supports HMAC, RSA, ECDSA, PSS, and EdDSA families; its documented crypto backends include OpenSSL, LibreSSL, and wolfSSL.
- The current project documentation identifies v0.7.3. The exact release and backend versions must be pinned and reviewed before use.
- Requires a compatible cryptographic backend and build integration. UE 5.8 toolchain, target-platform packaging, OpenSSL selection, Android/iOS implications, and Shipping-build compatibility have not been tested.

**Assessment:** Candidate for a dedicated-server verifier only. Do not add it to the UE project yet. A small standalone proof-of-build and cross-language test suite is required first: backend-issued test vectors must verify identically in the C++ implementation, and malformed, expired, wrong-issuer, wrong-audience, wrong-algorithm, and altered-payload cases must reject.

## 3. Unreal Engine 5.8 packet protection findings

Epic's UE 5.8 API reference documents:

- `PacketHandler` as the pipeline that forwards packets through configured handler components.
- `FEncryptionComponent` as the encryption component base, with key-setting and enable/disable APIs.
- `FAESGCMHandlerComponent` as an AES-256-GCM packet encryption component. The API documents an IV size, authentication-tag size, and decryption-failure handling.
- `FAESHandlerComponent` as AES-256 ECB. Epic's `FAES` API documentation explicitly warns that its block-by-block approach leaks repeated-block structure and says not to use it for new encryption work.
- `net.AllowEncryption=2` as the mode that requires encryption server-side when the encryption PacketHandler setup is in place.

**Assessment:** Investigate the UE 5.8 AES-GCM PacketHandler implementation first. Do not select the legacy AES-ECB handler for new security-sensitive traffic. AES-GCM is authenticated encryption, but the existence of this component does not solve authenticated key establishment, key rotation, nonce lifecycle, peer identity, or grant replay.

**Critical limitation:** `SetEncryptionKey`/`SetEncryptionData` are key-installation interfaces, not a secure key-exchange protocol. Never embed a static symmetric key in the client build or distribute the same permanent secret to every player.

## 4. One-time grant and replay-prevention design

A signed grant should include, at minimum:

- `iss`: exact backend issuer.
- `aud`: exact admission service / game-server verifier audience.
- `sub`: canonical PSZ account identifier, not a display name.
- `match_id`: exact match.
- `server_instance_id`: exact allocated server instance.
- `reservation_id`: exact player reservation.
- `jti`: cryptographically random, unique grant identifier.
- `iat`, `nbf`, `exp`: issuance, not-before, and expiry timestamps.
- `platform`: identity provider that was actually verified by the platform adapter, not a client-asserted string.
- `protocol_version` / `build_id` where compatibility policy requires them.

Validation sequence:

1. Parse with strict size limits and reject malformed input before expensive work.
2. Verify the signature using a pinned allow-list of algorithms and a trusted issuer key. Never let an untrusted token header choose an arbitrary algorithm or remote key URL.
3. Validate exact issuer, audience, token type, required claims, time window, and allowed clock skew.
4. Verify the authenticated platform identity and bind it to the canonical PSZ account. Never trust a client-supplied SteamID, EOS Product User ID, or player name as proof.
5. Compare `match_id`, `server_instance_id`, and `reservation_id` against the server's current allocation/reservation state.
6. Atomically consume `jti` / reservation in a shared authoritative store. A successful first consume changes the state; a concurrent or later consume must fail.
7. Only then mark the connection admitted. Any missing dependency or ambiguous state is a rejection in official matchmaking.

### Atomic consume requirement

A read-then-write sequence is not sufficient: two server processes can both observe an unused grant and both accept it. The consume operation must be one atomic conditional write or transaction, with a uniqueness constraint / compare-and-set semantics and a TTL no shorter than the maximum grant lifetime plus clock-skew allowance.

An in-memory map or the current simple file-backed directory store is not a suitable distributed replay store for multiple server instances. Select the production state store only after deployment architecture is chosen. The grant validation interface should be abstracted so a transactional SQL store or a Redis atomic primitive can be evaluated without changing game-facing admission contracts.

Offline signature verification is useful for authenticity and can reduce backend round trips, but it cannot by itself enforce one-time use, immediate revocation, or current reservation status.

## 5. Secure transport boundary

Do not send the bearer grant as:

- a plaintext URL query option;
- an ordinary unauthenticated Unreal `NMT_Login` field;
- an unencrypted first UDP payload;
- a value that can be copied from logs, crash reports, analytics, or command lines.

Potential design to investigate (not yet approved): a short-lived, authenticated pre-admission exchange that establishes a per-connection key using a reviewed standard protocol/library, then carries the grant or a proof bound to the fresh session. The exchange must bind the fresh server challenge, account, match, server instance, and protocol version; resist replay and downgrade; and protect the grant from passive observation and active modification.

Do not invent a custom cryptographic handshake. Select a standard, maintained implementation and test it against documented vectors and adversarial cases. The exact protocol, transport, key schedule, and UE integration remain undecided.

## 6. Provider identity remains separate

- Windows/Steam: validate a Steam session ticket using the documented Steam Game Server authentication flow and wait for the asynchronous validation result before admission. The verified Steam identity is then mapped to the canonical PSZ account and checked against the backend reservation.
- Android/iOS: do not assume Steamworks session tickets are available. Use the selected mobile identity provider flow and map the verified provider identity to the same canonical PSZ account.
- EOS trusted-server credentials authenticate the server's use of EOS services; they are not player credentials and must not be treated as proof of a player's identity.

## 7. Fail-closed and observability requirements

Official matchmaking must reject admission when any required step fails, times out, or returns an unknown result. There must be no anonymous fallback, no 'skip verification if provider unavailable' branch, and no automatic admission on ticket issuance or validation errors.

Log structured reason codes, not bearer grants, private keys, Steam tickets, EOS tokens, or raw credentials. Distinguish at least: malformed grant, bad signature, wrong issuer/audience, expired/not-yet-valid, identity mismatch, wrong match/server, already consumed, backend unavailable, replay store unavailable, and secure-channel failure.

Community-server admission can have a separately documented policy, but it must not silently weaken official matchmaking admission.

## 8. What is and is not approved

| Item | Status |
|---|---|
| `panva/jose` as backend JWT candidate | Research candidate; not added to dependencies |
| `jwt-cpp` as C++ verifier candidate | Research candidate; UE 5.8 build not tested |
| UE 5.8 AES-GCM PacketHandler | Officially documented candidate; key establishment not solved |
| UE legacy AES-ECB PacketHandler | Rejected for new security-sensitive traffic |
| Grant claim set and validation order | Design proposal |
| Atomic one-time consume | Mandatory requirement; storage implementation not selected |
| Custom handshake / key exchange | Not approved |
| Production admission code | Not implemented |
| Cross-platform / UE Shipping validation | Not tested |

## 9. Next verification tasks

1. Inspect the actual UE 5.8 AES-GCM PacketHandler plugin source and configuration path when the engine source/install is available; verify nonce generation, per-direction key handling, packet sequence/replay behavior, and failure defaults.
2. Confirm `panva/jose` Node engine support against the chosen backend runtime and write strict issuer/audience/algorithm/type/claim validation tests.
3. Build a standalone C++ compatibility test for `jwt-cpp` with the intended UE 5.8 compiler and crypto backend before adding it to the game module.
4. Select a standard secure channel / authenticated key-establishment approach; do not write custom cryptography.
5. Choose the shared authoritative reservation/replay store and prove atomic consume under concurrent requests.
6. Add backend contract and tests only after the grant and consume semantics are frozen.

## Sources

- Epic UE 5.8 PacketHandler API: https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/PacketHandler?application_version=5.8
- Epic UE 5.8 AES-GCM component: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/AESGCMHandlerComponent/FAESGCMHandlerComponent
- Epic UE 5.8 AES-ECB component: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/AESHandlerComponent/FAESHandlerComponent
- Epic UE 5.8 warning about legacy `FAES`: https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/Core/FAES
- Epic UE 5.8 `net.AllowEncryption` reference: https://dev.epicgames.com/documentation/unreal-engine/unreal-engine-console-variables-reference
- `panva/jose` repository: https://github.com/panva/jose
- `panva/jose` security policy: https://github.com/panva/jose/security/policy
- `panva/jose` releases: https://github.com/panva/jose/releases
- `jwt-cpp` repository: https://github.com/Thalhammer/jwt-cpp
- `jwt-cpp` documentation: https://thalhammer.github.io/jwt-cpp/
- Agones player tracking API reference (illustrates server-side connection tracking; not a one-time credential protocol): https://github.com/agones-dev/agones/blob/main/pkg/sdkserver/sdkserver.go

---

**Verification note:** This document records official API documentation and repository metadata reviewed during research. It does not claim that any library has been compiled into Plague-Strike Zombie, that the cryptographic protocol has been implemented, or that UE 5.8 runtime behavior has been tested.