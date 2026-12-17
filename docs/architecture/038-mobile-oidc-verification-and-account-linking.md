# Mobile OIDC Verification and Account Linking

Status: backend implementation committed; production provider configuration and mobile-client integration remain outstanding.

## Scope

This stage adds server-side Apple and Google ID-token verification for both first-login/account creation and authenticated account linking. It does not add a native UE client or production provider configuration.

Steam remains enabled by default. Apple and Google login and account linking are enabled only when their exact ID-token audiences are configured. The current API runtime does not wire an EOS proof verifier.

## Provider configuration

Optional environment variables:

- `APPLE_ID_TOKEN_AUDIENCE`: exact Apple client ID expected in the ID token `aud` claim.
- `GOOGLE_ID_TOKEN_AUDIENCE`: exact Google OAuth client ID expected in the ID token `aud` claim.

Values are identifiers, not secrets. Do not put private keys or client secrets in these variables. If an audience is absent, that provider is not instantiated and its login and account-link routes remain unavailable.

## Verification policy

The server uses fixed provider JWKS endpoints:

- Apple: `https://appleid.apple.com/auth/keys`
- Google: `https://www.googleapis.com/oauth2/v3/certs`

The token header cannot choose a key URL. Verification requires:

- provider-specific signature against the provider's pinned JWKS endpoint (Apple ES256; Google RS256);
- exact provider issuer (Google accepts its two documented issuer spellings);
- configured primary audience, with every additional `aud` value rejected unless explicitly listed in `trustedAudiences`;
- if `azp` is present, it must be listed in `authorizedParties`; tokens with multiple audiences are rejected unless `azp` is present;
- required `sub`, `nonce`, `iat`, and `exp` claims;
- maximum token age of 600 seconds and 5 seconds of clock tolerance;
- provider-specific exact nonce validation: Apple token nonce equals the Base64URL SHA-256 digest of the raw challenge nonce; Google token nonce equals the raw challenge nonce.

The verifier defaults both allow-lists to the single configured audience. A hybrid client that legitimately receives tokens with additional audiences or a distinct authorized presenter must explicitly configure `trustedAudiences` and `authorizedParties`; do not broaden either list without confirming the provider's registered client IDs. The API runtime can explicitly configure these lists with `APPLE_ID_TOKEN_TRUSTED_AUDIENCES`, `APPLE_ID_TOKEN_AUTHORIZED_PARTIES`, `GOOGLE_ID_TOKEN_TRUSTED_AUDIENCES`, and `GOOGLE_ID_TOKEN_AUTHORIZED_PARTIES`; each list is comma-separated, bounded to ten unique client IDs, and its trusted-audience list must include the configured primary audience. If the optional lists are omitted, the strict single-client default remains.

The canonical identity subject is the verified `sub` claim. Email, display name, and other profile fields are not used to identify or merge accounts.

JWKS resolution uses a 5-second timeout, a 30-second refresh cooldown, and a configurable cache age (default 10 minutes). Verification fails closed if keys cannot be obtained or claims/signatures do not validate.

## Challenge binding

For authenticated account linking, the challenge response includes `providerNonce`, derived from the high-entropy, single-use challenge token using SHA-256 and Base64URL encoding. The completion path derives the same expected nonce from the submitted challenge token and passes it to the provider verifier. First-login uses a separately persisted server-generated 256-bit nonce returned by the login challenge endpoint.

Nonce handling is provider-specific:
- Apple first-login: compute SHA-256/Base64URL of the raw server challenge nonce and pass that digest as `ASAuthorizationAppleIDRequest.nonce`.
- Google first-login: pass the raw server challenge nonce to Credential Manager `setNonce()`.
- Apple account linking: pass the returned `providerNonce` (SHA-256/Base64URL of the raw challenge token) as the Apple request nonce; keep the raw challenge token for the PSZ completion request.
- Google account linking: pass the returned `providerNonce` directly to Credential Manager `setNonce()`.

Do not assume raw and hashed nonce handling are interchangeable between SDKs. Verify the actual ID-token nonce claim on real devices before release.

The challenge remains bound to the authenticated PSZ account and server-side session. The database consumes it atomically with the identity insertion and audit event. The unique provider-subject and account/provider constraints prevent identity reuse and multiple identities of the same provider on one account.

## Database

Migration `018_mobile_identity_providers.sql` extends the provider allowlists for:

- `account_platform_identities`
- `account_identity_link_challenges`
- `account_identity_audit_events`

Migration `019_mobile_auth_challenges.sql` creates the provider-bound, short-lived, one-use OIDC login challenge table. The migrations do not change match-admission proof verification. The admission contract can represent Steam/EOS providers, but the current API runtime injects only the Steam verifier for trusted reservation issuance; no EOS runtime verifier is wired. Apple/Google ID tokens are not accepted as Dedicated Server admission tickets.

## Current limitations

- The UE 5.8 reference package now contains provider-neutral HTTP calls and coordinator flows for login, linking, linked-identity listing and unlink. It is not compiled, integrated into the game, or connected to native Apple/Google SDK adapters.
- There is no native Unreal Engine integration or device-level validation.
- No Apple/Google client IDs are configured in a production environment.
- The backend's account-linking runtime only enables Apple/Google when their audience variables are explicitly supplied.
- App Store / Google Play policy review, account deletion UX, and final login UX remain separate release gates.

## Verification

CI covers TypeScript type-checking, production build, Apple ES256 and Google RS256 issuer/audience/signature/nonce tests, provider-specific mobile first-login nonce tests and HTTP-handler tests, PostgreSQL account-linking tests, and migration/backup checks. A passing CI run does not replace live provider configuration or device testing.
