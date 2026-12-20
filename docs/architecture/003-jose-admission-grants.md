# JOSE admission-grant signing and verification

**Status:** ES256 signing and verification adapter implemented with automated cryptographic tests. This is a backend library integration, not a deployed key-management service or a completed UE 5.8 verifier.

## Selected profile

- Package: `jose` 6.x, MIT, ESM; backend CI uses Node.js 22.
- JWS algorithm: `ES256` (ECDSA P-256 with SHA-256).
- Protected `typ`: `psz-admission+jwt`.
- Private signing key: PKCS#8 PEM, injected at runtime from secret/configuration infrastructure.
- Public verification key: SPKI PEM, injected as trusted configuration; no token-controlled `jku`, `x5u`, or remote key lookup.
- Optional `kid` is a label for deployment key rotation; this first adapter uses one explicitly configured verification key and does not implement a key ring.

ES256 was selected for this first interoperable profile because `jose` supports it and the candidate C++ `jwt-cpp` library documents an ES256 implementation backed by OpenSSL. This is library-level algorithm availability only; it does not prove Unreal Engine 5.8 toolchain or Shipping-build compatibility.

## Implemented

- `createJoseAdmissionGrantIssuer` signs schema-checked claims and enforces issuer, audience, and maximum grant lifetime.
- `createJoseAdmissionGrantVerifier` imports a configured public key and calls `jwtVerify` with an explicit `ES256` allow-list, issuer, audience, protected `typ`, clock tolerance, and required claims.
- Signature, token-format, protected-header, issuer/audience, and standard time-claim failures return `invalid`.
- Invalid key material fails during adapter initialization, allowing the hosting process to fail startup rather than silently disabling verification.
- Tests generate ephemeral P-256 key pairs in memory; no private key or production secret is stored in the repository.

## Security boundaries still open

- Production key generation, storage, access controls, rotation, revocation, and audit logging are not implemented.
- `kid` is emitted by the signer when configured, but verifier key-ring selection/rotation is not implemented.
- Platform authentication (Steam/EOS/Apple/Google), reservation creation, and shared atomic replay storage remain separate integrations.
- The C++ dedicated-server verifier has not been implemented or built in UE 5.8. The same ES256 public-key profile is a candidate for that work, not a verified engine integration.
- This adapter does not implement transport encryption, account authorization, rate limiting, or deployment hardening.

## Test scope

- valid ES256 sign/verify round trip
- wrong signing key rejected
- wrong protected `typ` rejected
- wrong audience rejected
- signer rejects excessive lifetime
- signer rejects issuer mismatch

## References

- `jose` JWT verification options: https://github.com/panva/jose/blob/main/docs/jwt/verify/interfaces/JWTVerifyOptions.md
- `jose` JWT verification API: https://github.com/panva/jose/blob/main/docs/jwt/verify/functions/jwtVerify.md
- `jwt-cpp` documents ES256 support: https://thalhammer.github.io/jwt-cpp/structjwt_1_1algorithm_1_1es256.html
- JWT specification and algorithm profile context: https://www.rfc-editor.org/rfc/rfc7519

**Verification status:** GitHub Actions must pass before this adapter is marked CI-verified. No UE build or production deployment is claimed.
