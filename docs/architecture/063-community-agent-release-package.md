# Community Agent standalone release packaging

Status: reproducible package script and CI archive verification; no release upload or host deployment.

## Build

Run from the repository root:

```bash
npm ci
npm run package:community-agent
```

The command builds TypeScript and creates:

- `artifacts/psz-community-agent-0.1.0.tar.gz`
- `artifacts/psz-community-agent-0.1.0.tar.gz.sha256`

The version in the archive name is read from the repository package version. Generated artifacts are ignored by Git.

## Archive contents

- The daemon entry point and its seven local runtime modules under `dist/`.
- A minimal `package.json` with ESM mode.
- The Community Agent systemd unit.
- A non-secret environment example.
- The exact-unit Polkit example.
- The daemon deployment README.

The package excludes backend `pg`/`jose` dependencies, `node_modules`, tests, source maps, bearer credentials and database configuration. The packaging script runs `node --check` on every included JavaScript file, scans for backend-only runtime imports, validates the tar archive and writes/verifies its SHA-256 checksum.

## Target host

- Node.js 22 must be installed at `/usr/bin/node`.
- Extract the archive into a versioned root-owned release directory and point `/opt/plague-strike-agent/current` at that directory.
- Install and review the packaged systemd unit, non-secret environment file, credential source and exact-unit Polkit rule.
- The Agent user must not be able to modify its own executable release, systemd unit, environment file, credential source or Polkit rule.
- The target server unit and Polkit rule must refer to the same exact unit name.

This package has only been validated in CI. It has not been copied to, installed on, or executed by the Oracle test VM.
