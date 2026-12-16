# 049 — API Linux systemd deployment template

## Scope and status

This document describes a provider-neutral Linux deployment template for the Node.js API. It is intended for a future VPS or other Linux host. It does not select a hosting provider, create a server, configure DNS/TLS, create credentials, apply production migrations, or deploy the application.

The API unit is separate from the provider-operation worker unit. It uses a separate release root and active symlink so the worker release-switch procedure cannot silently switch API code without restarting the API.

## Files and filesystem layout

- immutable API releases: `/opt/plague-strike-api/releases/<release-id>`
- active API release symlink: `/opt/plague-strike-api/current`
- environment file: `/etc/plague-strike/api.env`
- service identity: `psz-api:psz-api`
- systemd unit: `psz-api.service`

The API runs compiled JavaScript from `dist/server.js`; it does not run TypeScript source or install dependencies at startup.

## Network and TLS boundary

`src/node-api-server.ts` creates an HTTP listener. TLS must terminate at a separately managed reverse proxy or load balancer. The example binds Node to `127.0.0.1:8080`; do not expose that port publicly.

The reverse proxy must:
- accept public HTTPS only and present a valid certificate;
- proxy to the loopback API listener;
- preserve the request method, path, body and required headers;
- set a correct forwarding/client-address policy;
- be the only network path to the API listener.

Set `PUBLIC_ORIGIN` to the exact public HTTPS origin. Set `ALLOWED_ORIGINS` to the exact browser origins that are permitted by the application. `TRUSTED_PROXY_IPS` accepts exact IP addresses, not hostnames or CIDR ranges; populate it with the source addresses actually observed by the Node process. The application does not trust arbitrary forwarded headers as a public-origin source.

Firewall policy should allow public HTTPS to the reverse proxy and the minimum administrative access needed for operations. PostgreSQL should be reachable only from approved application/worker hosts or private network paths. Do not expose the database or Node loopback port to the public internet.

## Environment and secrets

Start from `ops/systemd/api.env.example`, but do not deploy its placeholders. The production environment file must be created by the operator or secret-management system and stored at `/etc/plague-strike/api.env`, owned by root and readable only by the `psz-api` group (for example, mode `0640`).

Important requirements enforced by `src/server-config.ts` include:
- explicit `DATABASE_SSL=true|false`; production should use `true` with certificate verification;
- exact HTTPS `PUBLIC_ORIGIN` and `ALLOWED_ORIGINS`;
- strong independent session, CSRF and rate-limit secrets;
- a PKCS#8 admission-grant signing key and a separate canonical Base64 32-byte token-encryption key;
- a backend-only Steam Publisher API key and numeric Steam AppID;
- a strong matchmaker service secret and unique service key ID.

Do not reuse one secret across unrelated purposes. Never put the Steam Publisher API key, admission signing key, database credentials or service secrets in a client build, repository, issue, log or support attachment. Optional Apple/Google audiences and orchestrator credentials must remain unset until their corresponding provider/service configuration has been reviewed.

## Database and migrations

Use a dedicated runtime database role for the API, separate from the migration-owner role. Grant only the privileges required by the deployed API version; do not run the API as a PostgreSQL superuser or schema owner.

Apply migrations as a separate controlled release step using the migration-owner identity. Before starting the API:
1. build and test the exact release commit;
2. run `npm run migrate -- status` against the intended database;
3. inspect `npm run migrate -- plan`;
4. apply pending migrations only under an approved change window and backup/recovery procedure;
5. confirm migration status is clean.

The systemd unit does not run migrations automatically. Do not put migration-owner credentials in the API environment file.

## Build and install

Build from a clean checkout of the reviewed commit:

```sh
npm ci
npm run typecheck
npm test
npm run build
npm prune --omit=dev
```

Prepare a new immutable release directory containing the complete runtime package: `dist/`, `package.json`, `package-lock.json`, production `node_modules/`, and the runtime files required by the application (including `migrations/` for controlled migration inspection). Do not overwrite an existing release ID.

Create a dedicated system account and directories:

```sh
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin psz-api
sudo install -d -o root -g root -m 0755 /opt/plague-strike-api/releases
sudo install -d -o root -g root -m 0755 /etc/plague-strike
```

Install each release as root-owned files. Install the populated environment file as root-owned and group-readable by `psz-api`; keep it out of the release directory. Install the unit:

```sh
sudo install -o root -g root -m 0644 ops/systemd/psz-api.service /etc/systemd/system/psz-api.service
sudo systemctl daemon-reload
```

Do not enable or start the unit until the reverse proxy, database grants, migrations, secret injection and release contents have been independently reviewed.

## Service behavior

The unit:
- runs as the unprivileged `psz-api` account;
- starts the compiled `dist/server.js` entry point;
- restarts after an unexpected process failure;
- sends SIGTERM for graceful shutdown and allows up to 45 seconds;
- uses a private temporary directory/device namespace and a read-only host filesystem;
- disables privilege escalation and restricts address families;
- writes application output to the system journal.

The 45-second stop allowance is an initial template value. Validate it against real request duration, deployment drain behavior and the target Linux distribution before production use.

## Operations and release changes

After installing a reviewed release and configuring its active symlink:

```sh
sudo systemctl enable --now psz-api.service
sudo systemctl status psz-api.service
sudo journalctl -u psz-api.service --since "1 hour ago"
```

The existing `scripts/switch-provider-worker-release.sh` controls only the provider worker's active symlink and service. It must not be used to switch the API release. API release activation and rollback require a separately reviewed API release-switch procedure; this document intentionally does not add an untested production switching script.

Monitor process restarts, API error rates, database connectivity, request latency and the reverse-proxy TLS boundary. A systemd `active` state proves only that the process is running; it does not prove successful player login, admission, matchmaking, provider provisioning or game-server connectivity.

## Verification boundary

The repository's deployment verifier checks the API unit and environment example for static consistency. GitHub Actions can run that check on the proposed files. Static checks do not prove that systemd accepts the unit on a target distribution, that file ownership/permissions are correct on a host, that a reverse proxy is secure, or that the API can connect to a real production database.

No VPS, DNS record, TLS certificate, firewall, production database, secret, provider account or live service is created by this template.
