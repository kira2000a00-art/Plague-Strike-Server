# 021 — PostgreSQL-backed API runtime composition

`createPostgresApiRuntime` is the asynchronous composition root. It imports the configured ES256 signing key before returning the runtime and wires:

- PostgreSQL session store and session service;
- Steam Web API ticket verifier and canonical Steam account login;
- PostgreSQL rate limiters for Steam login, session lifecycle and account linking;
- session authenticator and session-bound CSRF protection;
- Steam-only account-linking provider;
- private matchmaker reservation issuance route and authenticated Dedicated Server redemption route;
- HMAC service-request authentication and PostgreSQL nonce replay store, with separate matchmaker and per-server permissions;
- Steam proof verification and read-only canonical platform identity lookup;
- active match allocation lookup with Dedicated Server status and heartbeat freshness checks;
- optional HMAC-authenticated Dedicated Server orchestrator control routes, enabled only by a separate key pair;
- PostgreSQL-backed provider-operation outbox for durable, leased provider termination work and operator retry of dead letters;
- ES256 Admission Grant signing and verification, AES-256-GCM encrypted token persistence, and atomic one-time grant consumption;
- unified Fetch API router and Node.js HTTP listener.

## Required configuration

Supply a live PostgreSQL `Pool`, exact public HTTPS origin, exact allowed HTTPS browser origins, Steam Publisher API key and AppID, existing session/rate-limit secrets, a trusted client-key resolver, an unencrypted PKCS#8 P-256 private key for ES256 Admission Grants, a separate Base64-encoded 32-byte token-encryption key, grant issuer/audience/key ID/lifetime, matchmaker HMAC key ID and secret, server heartbeat freshness threshold, and (optionally) a separate orchestrator HMAC key ID/secret pair.

The matchmaker service key receives `reservation:issue` and `match:allocate`. Each configured Dedicated Server key is mapped to one exact `server_instance_id` and receives only `admission:redeem`. The orchestrator principal receives only `server:register`, `server:maintenance`, `server:drain`, and `server:terminate`. It is distinct from the matchmaker and per-server principals. If both orchestrator environment variables are absent, these routes return 404; if only one is supplied, startup configuration fails. The API overwrites `x-psz-runtime-client-key` using the trusted resolver; PostgreSQL rate limiters consume only that internal header.

## Operational requirements

- Apply migrations 001–016 before starting this runtime. The factory does not run migrations automatically.
- The private route is `POST /internal/reservations`; it rejects browser Origin headers and requires a valid service HMAC signature and nonce.
- Only Steam is configured for reservation issuance. EOS requests fail closed.
- Caller owns the PostgreSQL Pool and must implement graceful shutdown.
- Caller must bind/listen the returned Node server and provide TLS termination/private network controls.
- Configure the trusted proxy chain before using forwarded client addresses.
- Store all secrets in a secret manager; never commit them or expose the Steam Publisher API key or admission signing key to clients.
- The runtime has not been deployed. CI uses test keys and test doubles; no live Steam API credentials, production database, or UE Dedicated Server have been exercised.
- The orchestrator adapter records provider-created instances and atomically queues termination work; it does not call cloud APIs. A provider-neutral leased worker contract is implemented, but a concrete hosting-provider adapter, worker supervisor/schedule, secure delivery of heartbeat tokens, and UE heartbeat/drain code remain separate integration tasks.
