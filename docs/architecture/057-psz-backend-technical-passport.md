# Plague-Strike-Zombie Backend — Technical Passport

**Snapshot date:** 2026-12-27  
**Repository reviewed:** `kira2000a00-art/Plague-Strike-Server`, branch `main`  
**Reviewed main commit:** `04da1c6a6df0c30056512924701aff6dd377946d` (2026-12-19)  
**Purpose:** consolidated architecture and implementation-status reference. This is not a production-readiness declaration.

> The repository snapshot reviewed here is dated 2026-12-19, not the current date. Statements below describe the files visible at that commit. No live production database, deployed service, paid provider, UE build or production Dedicated Server was accessed during this review.

## 1. Status vocabulary

Use these labels throughout project documentation:

- **IMPLEMENTED** — implementation exists in the repository. This label alone does not mean production deployment.
- **PARTIAL** — some components exist, but required integration, policy, tests or operational pieces are missing.
- **DESIGNED** — architecture or contract is documented; implementation is not established.
- **NOT IMPLEMENTED** — no implementation was found in the reviewed repository.
- **NOT VERIFIED** — evidence is insufficient to claim implementation, test success, deployment or runtime behavior.

A passing unit/integration test proves only the behavior covered by that test. A fake provider proves adapter orchestration against the fake, not the real provider. A systemd template proves neither host installation nor service operation.

## 2. Product and repository boundary

- Product identity: **Plague-Strike-Zombie**, a standalone cross-platform game; not a Counter-Strike mod.
- Intended game engine: Unreal Engine 5.8.
- Intended clients: Windows PC, Android and iOS.
- Intended competitive mode: **Containment / Сдерживание**, asymmetric 5v5 People vs Zombies.
- This repository contains backend, server-directory, control-plane and reference-client code. It is not the complete UE game repository.
- The current backend matchmaking implementation still uses the legacy playlist ID `mutation-wars`. The target Containment policy must not be described as implemented until the backend contract, data compatibility and tests are deliberately updated.

## 3. Runtime stack and observed dependencies

| Area | Observed state |
|---|---|
| Runtime | Node.js 22+ |
| Language/module system | TypeScript, ESM |
| HTTP | Native Node HTTP modules; no Express/Fastify dependency found |
| Database | PostgreSQL 19 target; `pg` driver |
| JWT/JOSE | `jose` |
| Redis | No Redis client in current `package.json`; Redis use is **NOT VERIFIED / NOT IMPLEMENTED** in this runtime |
| Build | TypeScript compile to `dist/` |
| Tests | Node test runner through `tsx --test src/*.test.ts` |
| Deployment | Linux systemd templates and scripts; templates are not a live deployment |

Repository scripts include typecheck, test, build, API start, migration status/plan/up, maintenance, provider-operation worker, server-registration worker, server-process-bootstrap worker, matchmaking worker, provider-provisioning worker and deployment verification.

## 4. Current backend components

### 4.1 API, configuration and PostgreSQL runtime

**Status: IMPLEMENTED in repository; production deployment NOT VERIFIED.**

Observed code includes:

- `src/server.ts` — API process startup, PostgreSQL pool creation, startup database check, HTTP listen and graceful shutdown.
- `src/server-config.ts` — strict configuration parsing, explicit PostgreSQL SSL setting, exact HTTPS-origin validation, trusted-proxy address parsing, secret loading from environment / absolute `*_FILE` / systemd credentials, key validation and bounded pool configuration.
- `src/postgres-api-runtime.ts` and HTTP application/handler modules — composition of authentication, account, admission, matchmaking, Dedicated Server and Community Agent routes.
- `src/service-request-auth.ts` — HMAC-SHA-256 service request authentication with timestamp checks, nonce replay protection, permission scoping and constant-time signature comparison.
- `src/trusted-proxy-client-key.ts` — forwarded client address is trusted only through configured exact proxy IPs; CIDR support was not found.
- PostgreSQL TLS can be configured with certificate verification. The configuration accepts explicit `DATABASE_SSL=true|false`; production should use verified TLS.

The API's HTTP listener is not itself a public TLS terminator. The deployment contract expects a separately managed reverse proxy or load balancer, with the Node listener kept on loopback/private networking.

### 4.2 Accounts, authentication and sessions

**Status: PARTIAL.**

- Steam ticket verification exists through a server-side Steam Web API adapter with a fixed provider endpoint and configured AppID/key.
- Apple and Google OIDC ID-token verification code exists, including fixed JWKS/issuer/audience/time/nonce checks. Runtime availability is conditional on configured audiences.
- Canonical PSZ account mapping and PostgreSQL identity storage exist.
- Session issuance, opaque tokens, hashed token storage, rotation/revocation and session authentication exist.
- Identity link/unlink flows use authenticated PSZ sessions, expiring single-use challenges, provider proof, conflict checks and audit persistence.
- Email must never be used as an automatic account-merge key.

**Gaps / limits:**

- EOS verifier wiring is not present in the reviewed API runtime. An EOS identity column/provider enum or a design reference does not prove EOS authentication or admission is active.
- Native Apple/Google SDK integration into a built UE 5.8 application is not present in this backend repository.
- The current Apple ID-token-only flow does not establish authorization-code exchange, refresh-token storage or programmatic revocation.
- Refresh-token rotation/concurrency behavior needs continued integration testing; client-side single-flight behavior is required to avoid parallel refresh races.
- A single PSZ PlayerID across platforms is a product/architecture target, not proof that every platform login and linking flow is live.

### 4.3 Player admission and Dedicated Server control plane

**Status: PARTIAL to IMPLEMENTED in backend code; live UE integration NOT VERIFIED.**

Observed components include:

- Dedicated Server registry, heartbeat and lifecycle credentials.
- Server-bound ES256 admission grants with issuer/audience/type/time checks and match/server/process-generation/reservation binding.
- Atomic one-time grant consumption and replay prevention in PostgreSQL.
- Private HMAC-authenticated orchestrator endpoints for registration, stale sweep, drain, terminate and credential rotation.
- Match lifecycle endpoints for authenticated start, rolling lease renewal and terminal completion/outcome persistence.
- Atomic release of all ten player allocations on valid match completion.
- Expired pre-start allocation and expired rolling-lease recovery through bounded maintenance work.
- `src/dedicated-server-lifecycle-agent.ts` provides a reusable process-side heartbeat/match-lease client and watchdog.

**Critical integration boundary:** the lifecycle agent is not a UE 5.8 plugin or Linux game-server executable. A real UE host adapter, built Dedicated Server binary, provider process integration, player travel/join and real outage/restart tests were not verified.

### 4.4 Matchmaking

**Status: PARTIAL.**

Current source/documentation establishes a narrow first implementation:

- Exact legacy playlist ID: `mutation-wars`.
- Exactly ten distinct accounts.
- Tickets must match region and build.
- Cryptographically randomized team assignment split 5+5.
- Durable PostgreSQL queue/match/roster state, allocation request IDs, worker leases and retry fencing.
- Atomic allocation of the complete roster to one ready server with a fresh heartbeat and sufficient capacity.

Not established in the current worker:

- Containment playlist identity or final People-vs-Zombies team/class semantics.
- Parties (including party size up to five).
- MMR, Rank Confidence, calibration, ranked progression or annual recalibration.
- Ready check and leaver penalties.
- Low Priority queue isolation.
- Party-leader region expansion vote.
- Region/latency scoring or fallback.
- Reconnect/rejoin, match resume or player migration.
- Offline Containment vs bots.
- UE client endpoint response/travel and live player join.

Do not treat the 5+5 queue worker as the complete competitive matchmaking system.

### 4.5 Provider provisioning and server process bootstrap

**Status: PARTIAL.**

The repository contains durable PostgreSQL provisioning intents, leased worker orchestration, retry/reconciliation logic, server-registration handoff, encrypted-at-rest registration credentials and a process-bootstrap worker contract. The provider adapter is supplied as a trusted module path; no provider SDK is bundled.

A fake adapter and PostgreSQL tests can validate backend orchestration. They do not prove behavior against Oracle Cloud, AWS, GameLift or another real provider.

Not established:

- Selected production cloud provider and account.
- Real provider adapter, credentials and resource creation.
- Production secret-manager integration.
- Production VM/container image and UE Dedicated Server process launch.
- Real spend/billing enforcement. Resource-count caps are not a currency budget.
- Production autoscaling, regional fleet behavior or measured capacity.

EOS Sessions and Steam Game Servers APIs must not be mistaken for generic VM provisioning/autoscaling services.

### 4.6 Community VPS Agent

**Status: PARTIAL.**

The current repository includes PostgreSQL-backed pairing/enrollment, one-time pairing codes, scoped Agent credentials, heartbeat, command polling, acknowledgement/result handling, generation fencing and rate-limit storage.

The current architecture document explicitly lists missing release work, including long polling, owner-facing command-queue HTTP routes, credential rotation/revocation, Agent binary and local secure credential storage, durable Agent-side command deduplication, process supervision, signed update artifacts and rollback. The current change's tests were documented but not executed in that document. Do not call this a released/production-ready Agent.

## 5. Database and migration state

- Target major version: PostgreSQL 19.
- Migration runner supports `status`, `plan` and explicit `up`; it checks applied migration checksums and refuses unknown or changed applied history.
- The tracked migration files visible on reviewed `main` are versions 001–032 and 054–056. The version gap 033–053 is real in the current directory listing; architecture documents with those numbers do not themselves create SQL migrations.
- **Migration 054 needs investigation before application.** It replaces a trigger function that references `public.player_inventory_state` and `public.player_inventory_events`. No tracked migration in the reviewed tree was found creating those tables, and code search found no corresponding table definitions. The live database state was not inspected. Do not run migration `up` until the dependency and intended migration lineage are resolved.
- Migrations 055 and 056 create Community Agent control-plane/fencing/rate-limit structures.
- Never edit historical migrations; any correction must use a new migration and a reviewed compatibility plan.
- No live database connection or production migration status was checked in this review.

## 6. Security, networking and anti-cheat direction

### Implemented backend controls

- Provider ticket/ID-token verification where runtime-wired.
- Session-bound identity linking and audited unlink operations.
- HMAC service authentication, nonce replay protection and per-principal permissions.
- Server-bound, short-lived, one-time admission grants.
- PostgreSQL transaction/uniqueness/lease controls for queue allocation and lifecycle transitions.
- Credential digests rather than raw server bearer credentials in the registry; encrypted-at-rest registration credential envelopes where documented.
- Bounded request bodies, timeouts, worker batches and retries in the relevant modules.

### Designed or not implemented

- Direct client UDP gameplay connection to a public Dedicated Server endpoint, with HTTPS used for account/match/admission/control-plane traffic, remains a target topology requiring UE 5.8 validation.
- UE 5.8 packet/RPC validation, lag compensation, movement/weapon/ability validation and replication relevancy controls are not established by this backend repository.
- Anti-cheat telemetry event schema, aim-assist-aware aimbot detection, wallhack exposure reduction, replay evidence chain, build integrity, signed updates and ban-review workflow are architecture/research work, not a shipped anti-cheat system.
- No selected universal anti-cheat covers Windows, Android, iOS and all planned architectures by default. EAC/VAC/platform integrity capabilities must be checked against current official platform support and actual target builds.
- Google Play Integrity and Apple App Attest/DeviceCheck are integrity signals, not proof that cheating is impossible.
- Reports/sanctions workflows are not equivalent to cheat detection. Do not issue permanent sanctions from one uncorroborated statistical signal.

### Network and performance

Measure separately: client/server frame time, tick rate, RTT, jitter, packet loss, bandwidth, packet size, replication volume and queue/worker/database latency. Tick-rate examples (20/30/60 Hz) are test candidates, not a final setting.

No 100k+ concurrent-user capacity claim is supported by the reviewed code or a measured load test. Capacity must be established through staged load tests on selected hardware, database, network and provider configuration.

## 7. Platform capability reuse policy

Before implementing a duplicate service, verify current official capabilities, platform support, licensing, deployment prerequisites and limitations:

- [Epic Online Services documentation](https://dev.epicgames.com/docs/epic-online-services)
- [Steamworks SDK documentation](https://partner.steamgames.com/doc/sdk)
- [Unreal Engine 5.8 documentation](https://dev.epicgames.com/documentation/en-us/unreal-engine/unreal-engine-5-8-documentation)
- [Google Play Integrity](https://developer.android.com/google/play/integrity)
- [Apple DeviceCheck / App Attest](https://developer.apple.com/documentation/devicecheck)

Use Steamworks for Steam-scoped capabilities where appropriate; do not assume Steam-only services cover native mobile clients. Evaluate EOS for cross-platform services where the exact EOS product supports the target platforms. Preserve a separate canonical PSZ PlayerID and explicit provider-identity linking. Do not claim any provider capability is integrated merely because it is available in an SDK or service.

## 8. Deployment, backups and disaster recovery

**Status: PARTIAL templates / CI tooling; production operations NOT VERIFIED.**

- Linux systemd templates exist for API and selected workers, with separate service identities, credential loading and hardening.
- API TLS termination is expected at a separately managed reverse proxy/load balancer.
- API, provider worker, registration worker, bootstrap worker and matchmaking worker require separately reviewed runtime configuration and least-privilege PostgreSQL roles.
- Migration application is an explicit release step; services do not auto-migrate.
- CI workflow is configured for Node 22, PostgreSQL 19, typecheck, build, tests, deployment-template checks and a disposable PostgreSQL backup/restore drill.
- A CI backup/restore drill is not a production backup schedule.

Not verified/configured: production host, DNS, TLS certificate, firewall, database, secrets, offsite backup store, WAL archive/PITR, backup schedule, retention, restore drill on production-like infrastructure, failover, alert destinations, external maintenance scheduler and real provider account.

Initial RPO/RTO values discussed in research are design targets only. They are not service guarantees until supported by deployed backup/replication architecture and measured restore/failover exercises.

## 9. Research stages and implementation boundary

Research stages 1–22 are considered completed as architecture research, not as implementation. The later research areas include:

1. Linux process isolation and service identities.
2. Cross-platform anti-cheat capability limits.
3. Anti-cheat telemetry and contextual detection.
4. Replay capture and evidence integrity.
5. Build provenance and artifact verification.
6. Signed update and rollback design.
7. Provider capacity planning and autoscaling boundaries.
8. Direct game networking and separation from control-plane traffic.
9. Network performance measurement.
10. RPC, admission and replay security.
11. Server-side anti-cheat validation.
12. Account/session and provider identity security.
13. API, secret, PostgreSQL and internal service security.
14. PostgreSQL backup, restore and disaster recovery.

The research outcomes are design inputs. Before implementation, revalidate vendor documentation for the exact current versions, platforms, terms and product availability. In particular, UE 5.8-specific APIs and EAC/VAC support on every planned target must be verified against current official documentation and real builds.

## 10. Known blockers and next engineering sequence

1. Resolve migration 054's missing table-definition dependency and establish the complete intended migration history. Do not apply migrations to a live database during this investigation.
2. Reconcile legacy `mutation-wars` backend playlist naming with the approved Containment product contract through an explicit compatibility/migration plan.
3. Finish the Community Agent protocol and release blockers before calling it usable by community operators.
4. Select and implement one real cloud provider adapter only after provider, region, cost and operational ownership are explicitly approved.
5. Implement and test the UE 5.8 Dedicated Server host adapter, process lifecycle, admission, endpoint delivery and real client travel/join.
6. Wire and test the selected EOS/Steamworks/Apple/Google provider responsibilities without duplicating platform capabilities.
7. Complete the cross-platform anti-cheat, telemetry, replay and moderation design against actual Windows/Android/iOS constraints.
8. Define production backup/PITR, restore objectives, alerting, external maintenance scheduling and recovery runbooks.
9. Run measured load tests before setting capacity targets or making concurrency claims.

## 11. Verification record and limitations

This passport was prepared by reading the repository's default `main` branch files and directory listings. It did not execute `npm ci`, `npm run typecheck`, `npm run build`, `npm test`, a migration plan against a real database, a provider adapter, a UE build or a deployment. The latest CI run was not independently inspected in this review.

Relevant repository references:

- [Repository architecture index](../../ARCHITECTURE.md)
- [Pre-release readiness gates](042-pre-release-readiness-gates.md)
- [Matchmaking formation and allocation](046-mutation-wars-match-formation-and-allocation.md)
- [Trusted match lifecycle](048-trusted-match-start-and-lease-renewal.md)
- [Dedicated Server lifecycle agent](050-dedicated-server-lifecycle-agent.md)
- [Expired match recovery](051-expired-match-lease-recovery.md)
- [Community Agent implementation status](055-community-agent-control-plane-implementation.md)
