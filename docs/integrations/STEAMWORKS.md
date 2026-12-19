# Steamworks integration status

> **TEMPORARILY DISABLED — STEAMWORKS NOT CONFIGURED**

The repository preserves its Steam integration code, but the public API does not activate it until the game has a real Steamworks application and server-side Publisher Web API credentials.

## Current behavior

- `STEAM_AUTH_ENABLED` defaults to `false`.
- With the flag false, `STEAM_APP_ID` and `STEAM_PUBLISHER_API_KEY` are not required and are not passed to the runtime.
- The Steam ticket verifier, Steam login service, and Steam login HTTP handler are not constructed.
- `POST /v1/auth/steam` returns `404 NOT_FOUND`; it does not create a session or accept an unverified identity.
- Steam is not included in the enabled account-link providers. The account-link route is unavailable (`404`) if no other verified provider (Apple or Google) is configured.
- The Steam-backed internal reservation-proof route is not registered (`404`). No fallback or trusted-client bypass is provided.
- Player admission does not select legacy Steam identity rows while this flag is false; it can use the other configured/retained identity providers instead.
- Existing Steam implementation files, database tables, migrations, and tests are retained. This change does not delete or rewrite historical Steam data.
- Apple and Google login remain independently optional and are enabled only when their respective OIDC audience is configured. Disabling Steam does not imply that another login provider is configured.

The API still requires `STEAM_RATE_LIMIT_PEPPER` because the current shared authentication rate limiter is also used by the optional Apple/Google mobile-auth handlers. The variable name is historical; do not remove it as part of this Steamworks switch.

## Re-enable checklist

Do not enable this integration until a real Steamworks application exists and its ownership/configuration is confirmed.

1. Obtain the production Steam App ID from the Steamworks application.
2. Create/obtain the server-side Steam Publisher Web API key through the authorized Steamworks account. Never place this key in a client build or commit it to Git.
3. Configure these secrets in the deployment environment:
   - `STEAM_AUTH_ENABLED=true`
   - `STEAM_APP_ID=<real numeric App ID>`
   - `STEAM_PUBLISHER_API_KEY=<server-side Publisher Web API key>`
4. Keep the key out of source control, logs, screenshots, and chat. Use the deployment provider's secret/environment interface.
5. Run `npm ci`, `npm run typecheck`, `npm test`, and `npm run build`.
6. Verify the Steam ticket verifier against the real App ID and an actual Steam authentication ticket in a controlled test environment.
7. Verify end-to-end behavior for:
   - Steam login and session issuance;
   - Steam account linking and unlinking, including the last-login-identity protection;
   - Steam-backed reservation proof verification and account/allocation matching;
   - invalid, expired, replayed, and provider-unavailable ticket cases;
   - player admission provider selection with both Steam and non-Steam linked identities.
   - rate limits, CORS/origin handling, and session/CSRF behavior.
8. Confirm that the Steam login and internal reservation routes are active only in the enabled deployment, and that disabling the flag returns them to the fail-closed state.
9. Review migration compatibility and existing Steam identity rows before production rollout. Do not delete legacy identity data.

## Rollback

Set `STEAM_AUTH_ENABLED=false` and redeploy. The Steam login, Steam account-link provider, and Steam-backed internal reservation route will be omitted again. Do not delete Steam credentials or source files as a rollback step; remove deployed secrets separately only after confirming no other environment needs them.

## Scope boundary

This switch controls Steam-backed authentication and the Steam-proof-dependent internal reservation path. It does not claim that the full game, Steamworks application, matchmaking, or Dedicated Server admission flow is production-ready. Those systems require their own integration and deployment verification.
