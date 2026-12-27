# Agent Instructions — Plague-Strike-Zombie Backend

These instructions apply to this repository. They do not replace the game's Unreal Engine project rules.

## Project identity and scope

- The product name is **Plague-Strike-Zombie**. It is a standalone game, not a Counter-Strike mod.
- This repository is the Node.js/TypeScript backend and community-server directory/control-plane code. It is not the UE 5.8 game project and does not prove that a client or Dedicated Server binary exists.
- The intended game targets are Windows PC, Android and iOS. Treat cross-platform behavior as a product requirement, not as evidence that every platform integration is implemented.
- Read `ARCHITECTURE.md` and `docs/architecture/057-psz-backend-technical-passport.md` before changing architecture, endpoints, workers, persistent state or provider integration.

## Verified repository baseline

- Node.js 22+, TypeScript, ESM.
- HTTP server is built on Node's native HTTP modules; do not assume Express or Fastify.
- PostgreSQL 19 is the target database. The `pg` driver is used.
- Current direct runtime dependencies include `pg` and `jose`. There is no Redis client in the current `package.json`; do not document Redis as deployed or implemented.
- Keep the runtime and worker boundaries explicit. Workers use durable PostgreSQL state and bounded leases/retries where documented.
- The repository's current main branch is not the whole game. UE 5.8 client/server integration must be labeled absent until actual UE source, build and runtime evidence are supplied.

## Non-negotiable architecture and security rules

1. **Server authority:** never trust client-supplied damage, hit results, ammo, movement outcomes, ability cooldowns, match results, rewards or authoritative player identity. Validate commands and derive identity from authenticated server-side proofs.
2. **Provider proof:** never merge accounts by email. Link/unlink operations must remain authenticated, provider-proof-based, single-use where specified, conflict-safe and auditable.
3. **Secrets:** never commit credentials, private keys, API keys, tokens or production connection strings. Use the existing environment / `*_FILE` / systemd credential mechanisms. Never expose Steam Publisher API keys to clients.
4. **Service authentication:** preserve HMAC request signing, timestamp bounds, nonce replay protection, principal permissions and constant-time comparisons. Do not weaken checks to make tests pass.
5. **Admission:** preserve short-lived, server-bound, one-time grants; bind them to the PSZ account, match, server instance, process generation and reservation as required by the existing contract.
6. **Database transactions:** keep multi-row state transitions atomic. Preserve row/advisory lock ordering, idempotency keys, lease fencing, uniqueness constraints and bounded work.
7. **Migrations:** never edit an applied migration. Add a new uniquely numbered migration only after reviewing the full migration history, dependencies, rollback/recovery implications and PostgreSQL 19 tests. Do not run `npm run migrate -- up` against a live database without explicit approval and a reviewed backup/recovery plan.
8. **External side effects:** provider create/terminate operations must be idempotent and reconcilable by stable operation ID. An ambiguous provider outcome must not be treated as proof that no billable resource exists.
9. **Network boundaries:** keep player gameplay traffic separate from HTTPS control-plane traffic. Do not turn the backend into a game-packet relay without an explicit architecture decision.
10. **Operational claims:** a template, fake adapter, unit test or CI workflow is not a production deployment, provider integration, load test or live UE Dedicated Server test.

## Reuse platform capabilities before building replacements

Before implementing any account, social, lobby, session, voice, anti-cheat or platform feature, inspect the current official documentation and licensing/platform constraints for the relevant provider.

- **Steamworks** is Steam-platform functionality; do not assume it automatically covers Android/iOS clients or non-Steam users.
- **Epic Online Services (EOS)** may supply provider capabilities such as identity, friends, lobbies/sessions, voice and anti-cheat components. Verify the exact current product, platform support, prerequisites and terms before integration.
- **Apple** and **Google** identity/device-integrity mechanisms are platform-specific. Treat integrity verdicts as signals, not proof that a device or player is cheat-free.
- Do not claim EOS authentication, EOS admission verification, Steamworks client integration, EAC or VAC is wired into this runtime unless the code and tests show it. Current runtime wiring and gaps are recorded in the technical passport.

The canonical PSZ PlayerID remains the game's account identity. Provider IDs are linked identities; do not silently equate a provider subject (including EOS PUID) with the PSZ PlayerID.

## Matchmaking and product terminology

- The intended official competitive mode is **Containment / Сдерживание**, 5v5 People vs Zombies.
- The current backend source and older documents still contain the legacy `mutation-wars` playlist. Do not silently rename database values or claim Containment is implemented. Treat this as an explicit compatibility/migration task requiring review.
- Do not add parties, MMR, region fallback, reconnect, ranking, penalties or other matchmaking behavior unless the contract is approved and implemented with tests.
- Never describe the current 5+5 match formation worker as the complete product matchmaking system.

## Implementation workflow

- Make small, cohesive changes. Preserve existing public contracts unless a deliberate versioned change is approved.
- Keep TypeScript strict, validate untrusted input at boundaries, use bounded request bodies/timeouts/concurrency and avoid leaking internal errors.
- Add deterministic unit tests and PostgreSQL 19 integration tests for transaction, concurrency, replay, idempotency, lease and migration behavior.
- Run, where the environment permits:
  ```sh
  npm ci
  npm run typecheck
  npm run build
  npm test
  ```
- If PostgreSQL 19 or another prerequisite is unavailable, state exactly which checks were not run. Do not infer a passing result from the presence of a workflow.
- Update `ARCHITECTURE.md`, the relevant numbered architecture document and the technical passport when endpoints, tables, migrations, worker commands, required configuration or implementation status changes.
- Use the status labels in the technical passport consistently: `IMPLEMENTED`, `PARTIAL`, `DESIGNED`, `NOT IMPLEMENTED`, `NOT VERIFIED`.

## Repository and operational safety

- Work on a dedicated feature/documentation branch and open a pull request to `main` for review. Do not commit directly to `main`.
- Do not modify the user's working integration branch as part of an unrelated task.
- Do not merge pull requests, deploy, provision infrastructure, rotate production secrets, apply production migrations, alter DNS/firewall rules or incur paid costs without explicit user approval.
- Do not claim a 100k+ concurrent-player capacity, production readiness, recovery objective or anti-cheat effectiveness without reproducible measurements and documented evidence.
- Prefer existing EOS/Steamworks/platform capabilities over custom duplicates, but do not assume a feature is available on every target platform.
