# 021 — PostgreSQL-backed API runtime composition

`createPostgresApiRuntime` is the concrete composition root. It wires:
- PostgreSQL session store and session service;
- Steam Web API ticket verifier;
- canonical Steam account creation/login;
- PostgreSQL rate limiters for Steam login, session lifecycle and account linking;
- session authenticator shared by session and account-link routes;
- session-bound CSRF issue/verification;
- Steam-only account-linking provider;
- unified Fetch API router and Node.js HTTP listener.

## Required configuration

Supply a live PostgreSQL `Pool`, exact public HTTPS origin, exact allowed HTTPS browser origins, Steam Publisher API key, Steam AppID, session-binding pepper, CSRF secret, three independent rate-limit peppers, and a trusted client-key resolver.

The Node adapter overwrites `x-psz-runtime-client-key` using the trusted resolver. The PostgreSQL limiters consume only that internal header.

## Operational requirements

- Apply migrations 001–013 before starting this runtime. This factory does not run migrations automatically.
- Caller owns the PostgreSQL Pool and must implement graceful shutdown.
- Caller must bind/listen the returned Node server and provide TLS termination.
- Configure the trusted proxy chain before using forwarded client addresses. Do not trust arbitrary forwarding headers.
- Store all secrets in a secret manager; do not commit them or expose the Steam Publisher API key to clients.
- EOS account linking remains disabled until a challenge-bound EOS Connect verifier is implemented.
- The liveness endpoint does not test PostgreSQL readiness. Deployment orchestration must separately gate traffic on database connectivity and migration state.
- This runtime is composable and CI-tested; it is not a hosted/deployed production service and no live Steam API credentials have been exercised by CI.
