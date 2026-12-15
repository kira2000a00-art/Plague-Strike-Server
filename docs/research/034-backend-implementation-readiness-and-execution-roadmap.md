# Research 034 — Backend Implementation Readiness and Execution Roadmap

**Project:** Plague-Strike Zombie (PSZ)  
**Status:** source-backed implementation-readiness audit; documentation only  
**Branch / PR:** `research/steamworks-backend-scope-audit`, PR #5  
**Audit date:** 15 December 2026  
**Baseline:** repository `main` at `a246743d35d1a2980082606da75fc362c0bdba3b`  
**Research head inspected:** `b97028bc6bcc4e560c84f4d9d8dc3e34279af1e8`  
**Engine/platform direction:** UE 5.8; Windows PC, Android and iOS; official matches on PSZ-authoritative Dedicated Servers

## 1. Executive result

The backend is **a functioning set of tested Node.js/TypeScript and PostgreSQL components, not yet a complete online-game backend**.

The current `main` branch contains:
- Steam ticket verification and Steam-backed PSZ account creation/login;
- opaque PSZ sessions, token rotation/revocation primitives, cookie/bearer authentication and CSRF handling;
- Steam account-linking flow and provider-neutral contracts;
- ES256 admission-grant signing/verification primitives;
- PostgreSQL reservation creation and one-time grant consumption primitives;
- HMAC-authenticated internal service requests with timestamp, permission and shared nonce-replay controls;
- match-allocation storage primitives;
- a PostgreSQL Dedicated Server registry with one-time-returned heartbeat credentials and heartbeat processing;
- database migrations, maintenance/backup scripts and a GitHub Actions verification workflow.

The production runtime currently composes only the Steam login, session, Steam account-linking, rate-limit, CSRF, health and HTTP listener paths. The admission, reservation, match-allocation, service-auth gateway and Dedicated Server registry primitives are not composed into public/private production API routes by `createPostgresApiRuntime`.

Therefore, the repository does **not** yet establish an end-to-end flow of matchmaking → server allocation → player grant issuance → server redemption → UE Dedicated Server admission. No hosting provider, cloud environment, production database, game server binary, UE project or live deployment was verified in this audit.

## 2. Audit scope and method

The audit inspected the actual GitHub tree and source files rather than treating previous research documents as implementation evidence.

Inspected:
- repository trees for `main` and `research/steamworks-backend-scope-audit`;
- `package.json` and `.github/workflows/ci.yml`;
- `src/postgres-api-runtime.ts`, `src/api-http-application.ts`, `src/server.ts`, `src/server-config.ts`;
- Steam auth, session, account-linking and CSRF modules;
- admission/JWS, reservation issuer/store/gateway and trusted reservation resolver;
- match-allocation store, service request authentication and Dedicated Server registry;
- architecture document 007 and Research 033;
- current PR #5 metadata and Actions run for the exact PR head SHA.

This is a repository source audit. It is not a penetration test, cloud configuration audit, production database inspection, provider integration test or UE build/test.

## 3. Repository baseline and CI

### 3.1 Branch state

At audit time:
- `main` tree SHA: `a246743d35d1a2980082606da75fc362c0bdba3b`;
- Research branch head: `b97028bc6bcc4e560c84f4d9d8dc3e34279af1e8`;
- PR #5 is open, Draft, not merged; base is `main`;
- the Research branch contains the same inspected `src/`, `migrations/` and CI baseline as `main`, plus research documentation.

No production source code or migration is changed by this document.

### 3.2 Current verification workflow

`package.json` exposes:
- `npm run typecheck`;
- `npm run build`;
- `npm test`;
- migration and maintenance commands.

The single workflow `.github/workflows/ci.yml` defines one job named `verify`. It:
1. checks out the repository;
2. installs locked dependencies with `npm ci`;
3. runs TypeScript type-checking;
4. builds production JavaScript;
5. runs the TypeScript test suite;
6. runs PostgreSQL 16 backup/restore verification against a disposable CI database.

The workflow declares read-only repository contents permission. It is backend CI; it does not build Unreal Engine clients or Dedicated Server binaries, build/publish a container, deploy a service, run a provider allocation test, or verify a live production environment.

The GitHub Actions run queried for the exact PR head SHA `b97028bc6bcc4e560c84f4d9d8dc3e34279af1e8` was completed with conclusion `success` (run ID `49568758041`). This proves that the configured backend CI job passed for that commit. It does not prove deployment or runtime integrations.

## 4. Implemented backend capabilities

Status labels in this document:
- **Implemented primitive:** source code and associated tests exist, but may not be composed or deployed.
- **Composed runtime:** wired into the current API process/router.
- **Missing integration:** required production route, adapter, credentials, worker or external service is absent.
- **Not verified:** requires deployment, live provider access, UE build or environment evidence.

| Area | Current source evidence | Readiness |
|---|---|---|
| Steam login | `steam-ticket-verifier.ts`, `steam-auth-service.ts`, HTTP handler and PostgreSQL account store | Composed backend login path |
| Canonical PSZ accounts | Steam account creation and account/platform identity stores | Partial; Steam is the wired first provider |
| PSZ sessions | `session-service.ts`, PostgreSQL store and HTTP handler | Composed backend primitives and routes |
| Session security | Opaque random tokens, hashed storage, idle/absolute expiry, rotation/revocation, CSRF and rate limiting | Implemented backend controls; account-wide revoke-all/recovery/MFA remain separate gaps |
| Account linking | Challenge-based service, PostgreSQL store, HTTP handler | Steam wired; EOS/Apple/Google production verification not wired |
| Admission grant format | `jose-admission.ts` | ES256 signer/verifier primitive implemented; runtime keys/config absent |
| Admission validation | `admission.ts` | Validation/orchestration primitive implemented |
| Reservation persistence | `postgres-admission-store.ts` | PostgreSQL reservation and one-use grant consumption primitive implemented |
| Reservation issuance | `reservation-issuer.ts` | Internal issuance primitive implemented |
| Internal service authentication | `service-request-auth.ts`, PostgreSQL nonce store | HMAC auth primitive implemented; no production principal/key deployment verified |
| Trusted reservation resolution | `trusted-reservation-command.ts` | Steam/EOS platform-proof resolver primitive; EOS verifier not wired in runtime |
| Match allocation | `postgres-match-allocation-store.ts` | Basic allocation read/write primitive; no matchmaker/orchestrator composition |
| Dedicated Server registry | `dedicated-server-registry.ts`, migration 014 | Registry and heartbeat primitive; no provisioning route/provider integration |
| Community server directory | `directory.ts`, directory contracts and supporting modules | Validation/filter primitives exist; do not treat as the official match allocator |
| Health/readiness | `api-http-application.ts`, `server.ts` | Composed basic process and PostgreSQL readiness endpoints |
| Maintenance/backup | maintenance modules and scripts | Backend operational primitives; scheduled production execution not verified |
| UE 5.8 game integration | No `.uproject`/UE targets in this backend repository | Not present in this repository; not tested |

The repository contains 14 SQL migrations on the current baseline, through `014_dedicated_server_registry.sql`.

## 5. Critical integration gaps

### 5.1 Admission is not a live route

The current API router exposes health, Steam login, session management and account-link paths. It does not expose:
- an authenticated player admission-grant issuance route;
- a private Dedicated Server admission redemption route;
- a matchmaking/allocation API;
- a Dedicated Server provisioning or heartbeat HTTP route.

`createPostgresApiRuntime` composes Steam login, sessions, account linking, their PostgreSQL rate limiters, CSRF, the router and the Node listener. It does not instantiate or compose the admission signer/verifier, reservation issuer/store, service-auth gateway, match-allocation store or Dedicated Server registry.

The API environment parser also has no admission issuer/audience/key-ring configuration or Dedicated Server workload-identity credential configuration. Do not add a route before defining secret custody, principal identity, transaction boundaries and failure semantics.

### 5.2 Architecture document 007 contradicts its implementation

Current `docs/architecture/007-authenticated-reservation-issue-gateway.md` says the resolver validates an opaque player session credential.

The inspected implementation in `src/trusted-reservation-command.ts` instead:
1. parses a strict request containing only provider and platform proof;
2. verifies that proof through the configured Steam/EOS provider adapter;
3. maps the verified provider subject to an existing PSZ account;
4. loads that account's active allocation from trusted backend storage.

It does not authenticate an opaque PSZ session. The HMAC gateway authenticates the calling backend service principal, not the player named by the command. The gateway is not mounted as an HTTP route.

This is a security-relevant contract mismatch. **P0:** correct architecture document 007 to match the source, or separately approve and implement a deliberate change to the resolver. Do not expose the current HMAC gateway to game clients or describe its service authentication as player-session authentication.

### 5.3 Allocation state is not sufficient for production admission

`PostgresMatchAllocationStore.findActiveAllocation` returns the latest unexpired row marked `allocated`. The inspected adapter does not itself establish:
- a ready and healthy server process;
- current server build/protocol compatibility;
- roster membership and match lifecycle;
- process-generation/fencing validity;
- reservation capacity and race-safe allocation finalization;
- provider resource existence or endpoint readiness.

The allocation adapter is a useful persistence primitive, not a complete allocation authority or admission policy.

### 5.4 Dedicated Server registry is not a workload identity system

The registry creates a random heartbeat token, stores its SHA-256 digest and returns the raw token once. Heartbeats use a database row lock and monotonic sequence check; stale server marking is exposed as a bounded method.

The current registry does not by itself provide the full production lifecycle:
- authenticated provider/orchestrator provisioning endpoint;
- provider workload identity or server-process enrollment;
- separate admission-redemption credential and permission;
- credential rotation/revocation and process-generation fencing;
- complete allocator-owned state-transition enforcement;
- scheduled stale sweep and reconciliation worker;
- verified provider resource identity and actual endpoint readiness;
- integration into API runtime or UE Dedicated Server process.

Research 029 records an additional sequence-poisoning concern: a bearer-token holder can submit an extremely high sequence value, potentially preventing the legitimate process from sending later heartbeats until credential reset/rotation. This requires a defined sequence policy and credential recovery/rotation design before production exposure.

Do not reuse a heartbeat token as a server admission credential.

### 5.5 Matchmaker and hosting provider are not integrated

No production provider is selected or integrated. Research compares provider candidates but the repository does not currently contain a complete provider-neutral allocation orchestrator, worker/lease/reconciliation loop or provider adapter.

The following remain missing:
- trusted matchmaking input and roster authority;
- idempotent allocation request lifecycle;
- provider create/start/terminate adapter;
- ambiguous provider-create outcome reconciliation;
- readiness-gated endpoint publication;
- capacity and spend guardrails;
- server enrollment and fencing;
- draining, match finalization and termination workers.

### 5.6 Cross-platform identity remains incomplete

The current API runtime wires Steam verification for login and account linking. EOS/Apple/Google identity flows are not fully composed in the current runtime. Steam-only mobile authentication remains an unresolved product/platform feasibility question; do not treat it as solved by the presence of Steam PC login.

### 5.7 Production operations are not established

CI verifies code and a disposable PostgreSQL database. The repository audit did not establish:
- a production database or migration deployment process;
- secret manager/KMS and key rotation;
- production TLS termination, WAF/edge policy or network isolation;
- scheduled maintenance/backup monitoring and tested operational restore;
- alerting, incident response, SLOs or on-call process;
- container build/publish, SBOM/provenance or deployment pipeline;
- provider billing caps and production spend alarms.

## 6. Recommended implementation roadmap

The sequence below is dependency-driven. It is not a claim that the listed work has already been implemented.

### Phase 0 — Contract and security corrections (P0)

1. Correct architecture document 007 to match the actual platform-proof resolver and service-principal boundary.
2. Freeze explicit API trust domains: player session, external platform proof, internal backend service principal, Dedicated Server process credential and admission grant.
3. Define canonical PSZ account and linked-provider lookup semantics for a player session.
4. Define authoritative match/roster/allocation/server-readiness data contract.
5. Define process generation, fencing and separate heartbeat/workload credentials.
6. Define idempotency and retry behavior for grant issuance and redemption, including ambiguous database commit outcomes.
7. Review the Research 029 heartbeat sequence-poisoning risk and specify credential rotation/recovery.

**Exit gate:** architecture documents and source contracts agree; every credential has one principal and one purpose; no client-supplied IDs become authority.

### Phase 1 — Player admission-grant issuance (P1)

1. Add a read-only linked-provider identity lookup by canonical PSZ account.
2. Add an authoritative allocation/readiness policy that verifies match, roster, server state, build and protocol.
3. Define issuance idempotency and reservation cancellation/expiry.
4. Add a player HTTP handler that receives an already authenticated PSZ session; derive account ID only from that session.
5. Add CSRF protection for cookie sessions, strict body schema, no-store responses and shared per-account/per-client rate limits.
6. Add signer key configuration with explicit key ID, issuer, audience, lifetime and secret-manager integration.
7. Compose the issuance service into the runtime only after the persistence and failure contracts are tested.

**Exit gate:** route tests prove that account/match/server/provider identifiers from client JSON cannot override trusted session or backend state; duplicate retries are safe; unavailable signer/database fails closed.

### Phase 2 — Dedicated Server workload identity and redemption (P1)

1. Define authenticated server enrollment and process-generation creation.
2. Issue separate per-process workload credentials with key IDs, permission scope, expiry, rotation and revocation.
3. Bind credential to PSZ server instance, provider resource and process generation.
4. Add a private server-only redemption handler; never use player sessions or heartbeat tokens for this path.
5. Add connection-attempt challenge binding so a stolen grant cannot win a race on a different socket/attempt.
6. Extend persistence transactionally so reservation, grant ID, attempt ID and current process generation are checked atomically or by a documented equivalent protocol.
7. Add safe idempotent recovery for commit-success/response-lost cases.
8. Enforce network isolation and per-server rate limits.

**Exit gate:** concurrency tests across multiple API processes prove at-most-once admission; wrong server, stale generation, revoked credential, replay and ambiguous commit all fail closed or recover only the same attempt.

### Phase 3 — Matchmaking and provider allocation (P2)

1. Define trusted matchmaking request and roster authority.
2. Implement idempotent allocation records and state transitions.
3. Implement transactional outbox/worker lease and provider adapter contract.
4. Integrate one provider only after a UE 5.8 Dedicated Server prototype validates its lifecycle and transport requirements.
5. Reconcile uncertain create/start/terminate outcomes.
6. Publish endpoints only after authenticated game readiness and compatibility checks.
7. Implement capacity, region, timeout, scale-to-zero and spend guardrails.
8. Implement drain, match result/finalization and termination.

**Exit gate:** provider sandbox tests cover duplicate requests, provider timeouts, orphan resources, server crash/restart, endpoint readiness, capacity exhaustion, cancellation and cost ceilings.

### Phase 4 — Platform identity and social/service expansion (P2/P3)

1. Implement and test EOS Connect verification/linking if selected for the actual cross-platform identity model.
2. Evaluate Apple and Google identity requirements for mobile distribution and account recovery.
3. Resolve Steam-only mobile login feasibility without assuming Steamworks client APIs are available on mobile.
4. Add account recovery, revoke-all sessions, MFA/passkeys and security notifications before broad public launch.
5. Add purchases/entitlements, progression, social, reports/moderation and notifications as separate bounded domains, not as prerequisites for the first authenticated match.

**Exit gate:** platform-specific account creation, linking, unlinking, recovery and deletion are tested on real target platforms and reviewed against storefront requirements.

### Phase 5 — Production operations and release (P1 before public launch)

1. Choose deployment topology and provider based on measured UE 5.8 Linux Dedicated Server prototype results.
2. Establish production database migrations, encrypted backups and restore drills.
3. Add secret manager/KMS, credential rotation, least-privilege deployment identity and incident response.
4. Add structured redacted logs, metrics, tracing, alerts and operational dashboards.
5. Add backend container build, immutable image identity, SBOM/provenance and staging-to-production promotion.
6. Add load, soak, chaos and regional failure tests.
7. Define spend limits and automatic scale-down/kill switches.
8. Run end-to-end tests with Windows, Android, iOS clients and Linux Dedicated Server before claiming cross-platform launch readiness.

**Exit gate:** repeatable deployment/rollback, tested restore, measured capacity and cost, security review, and successful end-to-end match lifecycle on supported platforms.

## 7. Priority register

| Priority | Work item | Why it blocks progress |
|---|---|---|
| P0 | Correct architecture 007/source mismatch | Prevents wrong authentication model from being wired into a route |
| P0 | Define workload identity, process generation and fencing | Prevents heartbeat credentials or stale processes from impersonating a server |
| P0 | Define authoritative allocation/readiness contract | Prevents grants for stale, unready or incompatible servers |
| P1 | Player grant issuance route and idempotency | No public authenticated route currently issues a player grant |
| P1 | Private server redemption and connection-attempt binding | No server redemption route or socket-attempt binding currently exists |
| P1 | Key custody, rotation, revocation and rate limits | Admission and workload secrets are not configured in runtime |
| P1 | Provider allocation orchestrator | No complete official Dedicated Server allocation lifecycle exists |
| P1 | Production operations/security | No production deployment evidence exists |
| P2 | EOS/mobile identity verification | Current runtime's provider wiring is Steam-only |
| P2/P3 | Social, progression, purchases, moderation | Valuable product features, but should follow secure first-match lifecycle |

## 8. What should not be built yet

Until the P0/P1 contracts and prototypes are complete:
- do not expose `createReservationIssueGateway` directly to game clients;
- do not treat a signed grant alone as proof that the requesting socket is authorized;
- do not treat a heartbeat token as a server workload identity;
- do not add an arbitrary provider integration before a real UE 5.8 server prototype validates lifecycle and transport;
- do not add broad player-facing features ahead of the secure first-match path;
- do not call a research document, interface or passing CI run a production implementation.

## 9. Verification and limitations

Verified:
- current GitHub source tree and named source files on `main`;
- 14 migrations through migration 014;
- one backend CI workflow with job `verify`;
- PR #5 is open/Draft and not merged;
- Actions run `49568758041` for exact PR head SHA `b97028bc6bcc4e560c84f4d9d8dc3e34279af1e8` completed successfully.

Not verified:
- live production API or database;
- actual cloud provider account/resources or billing;
- Steam/EOS production credentials and live authentication;
- Linux UE 5.8 Dedicated Server build;
- Windows/Android/iOS packaged clients;
- game transport, admission callback and first live match;
- provider autoscaling, load, failover and cost behavior;
- production secret rotation, backup restore or incident drills.

A passing CI run establishes only that the configured automated backend checks passed for the inspected commit. It does not establish deployment, platform compatibility, operational readiness or security certification.

## Conclusion

PSZ has a meaningful backend foundation: Steam login, PSZ sessions, account linking, PostgreSQL persistence, admission primitives and server registry primitives. The next engineering milestone is to connect these components through explicit trust boundaries, not to add more isolated abstractions.

The critical order is: **correct the authentication contract → authoritative allocation/readiness → player grant issuance → server workload identity → connection-bound redemption → provider allocation lifecycle → UE 5.8 end-to-end validation → production operations**.

**Change scope:** documentation only. This research adds no TypeScript runtime code, SQL migration, endpoint, credential, provider account, cloud resource, UE project/build or production deployment.
