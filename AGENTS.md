# AGENTS.md — Plague-Strike Zombie Backend

## 1. Project identity

This repository contains backend components for Plague-Strike Zombie.

The backend supports:
- Player accounts and platform identity linking.
- Authentication and session management.
- Dedicated Server admission and lifecycle.
- Matchmaking and match allocation.
- Community Dedicated Server directory.
- Community VPS Agent control plane.
- Provider-operation workers and operational tooling.

This is an independent game backend. Do not copy or introduce Counter-Strike-specific implementations or assumptions.

## 2. Technology

Current repository implementation:

- Node.js 22.
- TypeScript 5.x.
- ECMAScript modules.
- PostgreSQL 19.
- `pg` for PostgreSQL access.
- Go 1.23 for the Linux Community Agent.
- GitHub Actions for CI.

Redis is part of the planned backend architecture, but is not currently an active dependency in `package.json`. Do not claim Redis functionality exists or introduce it without an approved implementation plan.

## 3. Repository structure

- `src/` — backend TypeScript implementation.
- `migrations/` — PostgreSQL schema migrations.
- `agent/linux/` — Linux Community VPS Agent.
- `ops/systemd/` — systemd service templates.
- `scripts/` — operational and verification scripts.
- `docs/architecture/` — architecture decisions, implementation status and release limitations.
- `.github/workflows/` — CI workflows.
- `ue-client-reference/` — reference UE client code, not a compiled game project.

Do not assume reference code is integrated into the actual Unreal Engine project.

## 4. Storage boundaries

- PostgreSQL is the primary transactional store for implemented account, identity, admission, matchmaking and control-plane functionality.
- The Community Server Directory also has a file-backed JSON snapshot store for self-hosted deployments with persistent local storage.
- Do not use ephemeral filesystems for persistent file-backed directory data.
- Do not replace an existing storage adapter or introduce a new one without checking its documented purpose and consistency guarantees.
- Redis is planned but is not currently an active repository dependency.

## 5. Engineering principles

- Prefer small, focused, reviewable changes.
- Preserve existing API contracts unless a change is explicitly intended.
- Use strict TypeScript types and validate all external input.
- Use parameterized SQL queries.
- Keep database transactions around operations that must be atomic.
- Enforce idempotency for retryable operations.
- Use explicit state transitions and validate the current state before mutation.
- Avoid duplicate implementations of existing functionality.
- Do not add dependencies without a concrete technical requirement.
- Do not silently remove existing functionality or migrations.

## 6. Security requirements

- Never trust client-supplied identity, permissions, ownership, match results, rewards or server state without server-side verification.
- Keep secrets out of source control, client applications, logs and error responses.
- Do not expose raw provider responses or internal database errors.
- Validate authentication and authorization independently.
- Apply Origin and CSRF protection to browser cookie-session mutations.
- Apply bounded request-body and response handling.
- Use rate limiting where the existing architecture requires it.
- Use cryptographically secure randomness for credentials and one-time challenges.
- Store credential digests instead of reusable plaintext secrets wherever the existing design supports it.
- Protect against replay, duplicate execution and stale process generations.
- Do not introduce arbitrary shell execution or client-controlled executable paths.

## 7. Platform integrations

Use Steam and Epic Online Services functionality where it already satisfies the required product functionality.

Do not create duplicate systems unnecessarily.

Keep external provider identities separate from the canonical Plague-Strike Zombie account identity.

Do not claim a provider integration is active merely because an interface, adapter or architecture document exists.

Verify actual runtime wiring and configuration before describing an integration as implemented.

## 8. PostgreSQL and migrations

- Use PostgreSQL for the transactional backend subsystems that depend on it.
- Migrations must have unique, correctly ordered version numbers.
- Never rewrite an already-applied migration to change production schema.
- Use transactions for multi-step state changes.
- Preserve foreign-key, uniqueness and concurrency guarantees.
- Consider retries, concurrent requests and process crashes.
- Do not run production migrations without explicit authorization.
- Do not introduce destructive cleanup without an approved retention policy.

## 9. Community Agent security boundary

The Community Agent must remain restricted to its assigned Dedicated Server.

- Pairing codes are short-lived and single-use.
- Agent credentials must remain protected.
- Backend commands must be validated against an explicit allowlist.
- Never accept arbitrary shell commands, unit names or executable paths from Backend requests.
- Preserve process-generation fencing and command idempotency.
- Treat interrupted execution as potentially indeterminate when safe replay cannot be guaranteed.
- Do not enable server updates until signed artifact verification and rollback are implemented.

The current Linux Agent is an initial implementation, not a production-certified product.

## 10. Development and verification

Backend:

```bash
npm ci
npm run typecheck
npm test
npm run build
```

Linux Community Agent:

```bash
cd agent/linux
go test ./...
go vet ./...
go build -trimpath -ldflags='-s -w' -o psz-community-agent ./cmd/psz-agent
```

Use the repository CI workflow as the authoritative automated verification result for the exact commit SHA.

Do not report tests as passed unless the corresponding result is available.

A passing CI run does not prove production deployment, real VPS compatibility, load capacity or production readiness.

## 11. Deployment safety

- Do not deploy production automatically.
- Do not run production migrations without explicit approval.
- Do not introduce paid infrastructure or services without approval.
- Treat systemd files as templates until installed and verified on a real host.
- Keep API, worker and Agent deployment boundaries separate.
- Do not claim cloud provisioning is operational without a real provider integration and successful verification.

## 12. Documentation and architecture maintenance

Keep this file synchronized with the actual repository.

When architecture, dependencies, API contracts, security requirements, directory structure or verification commands change:

1. Inspect the implementation and relevant architecture documents.
2. Identify outdated statements in this file.
3. Prepare the smallest necessary update.
4. Verify the update against the actual code and CI.
5. Present material architectural changes for review before applying them.

Distinguish implemented functionality, planned functionality and unverified functionality.

Do not turn proposals into implementation claims.

## 13. Change management

- Work in focused branches and pull requests.
- Do not merge Draft PRs without explicit approval.
- Do not force-push or rewrite shared history without approval.
- Do not weaken CI or security checks to make a change pass.
- Explain the purpose, affected files, verification results and remaining limitations of each substantial change.

The repository's actual implementation and approved architecture decisions take precedence over assumptions or outdated documentation.
