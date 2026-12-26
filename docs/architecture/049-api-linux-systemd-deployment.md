# 049 — API Linux systemd deployment template

## Scope and status

This document describes a provider-neutral Linux deployment template for the Node.js API. It is intended for a future VPS or other Linux host. It does not select a hosting provider, create a server, configure DNS/TLS, create credentials, apply production migrations, or deploy the application.

The API unit is separate from the provider-operation worker unit. It uses a separate release root and active symlink so the worker release-switch procedure cannot silently switch API code without restarting the API.

## Files and filesystem layout

- immutable API releases: `/opt/plague-strike-api/releases/<release-id>`
- active API release symlink: `/opt/plague-strike-api/current`
- non-secret environment file: `/etc/plague-strike/api.env`
- root-owned credential source directory: `/etc/plague-strike/credentials/`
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

Set `PUBLIC_ORIGIN` to the exact public HTTPS origin. Set `ALLOWED_ORIGINS` to the exact browser origins that are permitted by the application. For the Manager Steam OpenID flow, include `https://manager.plague-strike-zombie.com` in `ALLOWED_ORIGINS` and set `STEAM_OPENID_MANAGER_ORIGIN` to that same exact origin; the API config rejects a Manager origin that is not allowlisted. `TRUSTED_PROXY_IPS` accepts exact IP addresses, not hostnames or CIDR ranges; populate it with the source addresses actually observed by the Node process. The application does not trust arbitrary forwarded headers as a public-origin source.

Firewall policy should allow public HTTPS to the reverse proxy and the minimum administrative access needed for operations. PostgreSQL should be reachable only from approved application/worker hosts or private network paths. Do not expose the database or Node loopback port to the public internet.

## Secret handling

The API unit uses systemd `LoadCredential=` for required secret material (available since systemd v247; verify the target host version). systemd copies each root-owned source file into a per-service credential directory and exposes its path through `CREDENTIALS_DIRECTORY`. The application reads credential files named after the corresponding environment variable. It also supports an explicit absolute `<NAME>_FILE` path for non-systemd deployments. Supplying the same value through more than one source is rejected.

The required credential files are:

- `DATABASE_URL`
- `STEAM_PUBLISHER_API_KEY`
- `SESSION_BINDING_PEPPER`
- `CSRF_SECRET`
- `STEAM_RATE_LIMIT_PEPPER`
- `SESSION_RATE_LIMIT_PEPPER`
- `ACCOUNT_LINK_RATE_LIMIT_PEPPER`
- `COMMUNITY_AGENT_RATE_LIMIT_PEPPER`
- `ADMISSION_GRANT_PRIVATE_KEY_PEM`
- `ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64`
- `MATCHMAKER_SERVICE_SECRET`

Create all eleven required source files under `/etc/plague-strike/credentials/`, owned by root and readable only by root (for example, mode `0600`). systemd's service manager reads the source files and makes credentials available to the service. Do not put these values in `api.env`, the application release directory, a client build, repository, issue, log or support attachment.

The official systemd `systemd.exec(5)` documentation warns that environment variables are not suitable for secrets because they may be exposed through D-Bus and inherited by child processes; it recommends systemd credentials for sensitive material: [systemd.exec — Environment and credentials](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html).

Optional credentials may be added through a reviewed systemd drop-in when required:
- `DATABASE_SSL_CA` for a private PostgreSQL CA;
- `SERVER_ORCHESTRATOR_SERVICE_SECRET` when the orchestrator service is enabled;
- `DEDICATED_SERVER_SERVICE_KEYS_JSON` only if the legacy server-key configuration is explicitly required.

For the optional orchestrator, set its non-secret `SERVER_ORCHESTRATOR_SERVICE_KEY_ID` in `api.env` and load the secret under the exact credential name. Do not enable the orchestrator merely by creating the credential.

The non-secret settings belong in `ops/systemd/api.env.example`. Important requirements enforced by `src/server-config.ts` include:
- explicit `DATABASE_SSL=true|false`; production should use `true` with certificate verification;
- exact HTTPS `PUBLIC_ORIGIN` and `ALLOWED_ORIGINS`;
- a numeric Steam AppID;
- a PKCS#8 admission-grant signing key and a separate canonical Base64 32-byte token-encryption key;
- strong independent session, CSRF and rate-limit secrets;
- a strong matchmaker service secret and unique service key ID.

Do not reuse one secret across unrelated purposes. The Steam Publisher API key remains backend-only. Optional Apple/Google audiences and orchestrator configuration must remain unset until their corresponding provider/service configuration has been reviewed.

## Database and migrations

Use a dedicated runtime database role for the API, separate from the migration-owner role. Grant only the privileges required by the deployed API version; do not run the API as a PostgreSQL superuser or schema owner.

Apply migrations as a separate controlled release step using the migration-owner identity. Before starting the API:
1. build and test the exact release commit;
2. run `npm run migrate -- status` against the intended database;
3. inspect `npm run migrate -- plan`;
4. verify that every previously applied migration has a recorded version, name and matching SHA-256 checksum;
5. apply pending migrations only under an approved change window and backup/recovery procedure;
6. confirm migration status is clean.

**Legacy-schema baseline rule:** if public database relations already exist but `schema_migrations` has no recorded migration rows, the runner now fails closed. It will not label the database as entirely pending and will not replay migrations against an existing schema. Do not create baseline rows by guessing or by marking every migration applied. First inspect the actual schema and historical deployment records, map the database to the exact migration files that produced it, verify each migration's effects and checksum, and prepare a separately reviewed baseline/adoption procedure. Until that evidence exists, do not run `migrate up` on that database.

The systemd unit does not run migrations automatically. Do not put migration-owner credentials in the API environment file or API credential directory.

## Build and install

Build from a clean checkout of the reviewed commit:

```sh
npm ci
npm run typecheck
npm test
npm run build
npm prune --omit=dev
```

Prepare a new immutable release directory containing the complete runtime package: `dist/`, `package.json`, `package-lock.json`, production `node_modules/`, and the runtime files required by the application (including `migrations/` for controlled migration inspection). The release-switch script requires these paths and rejects any symlink anywhere in the release tree: this keeps runtime code and dependencies inside the managed release so the root-owned, read-only permissions cover the complete deployed tree. The current package has no workspace dependency layout requiring symlinks; if that changes, review the policy and deployment checks together rather than silently allowing external targets. Do not overwrite an existing release ID.

Create a dedicated system account and directories:

```sh
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin psz-api
sudo install -d -o root -g root -m 0755 /opt/plague-strike-api/releases
sudo install -d -o root -g root -m 0755 /etc/plague-strike
sudo install -d -o root -g root -m 0700 /etc/plague-strike/credentials
```

Install each release as root-owned files. Create the eleven required credential source files in the credentials directory as root-owned files with restrictive permissions (for example, `0600`). Install the non-secret environment file at `/etc/plague-strike/api.env`, owned by root and readable by the service account (for example, `root:psz-api`, mode `0640`). Install the unit:

```sh
sudo install -o root -g root -m 0644 ops/systemd/psz-api.service /etc/systemd/system/psz-api.service
sudo systemctl daemon-reload
```

The base unit requires all eleven credential source files to exist. If an optional credential is needed, add it through a reviewed systemd drop-in and keep the source file root-owned. Do not start the unit until the reverse proxy, database grants, migrations, secret injection and release contents have been independently reviewed.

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

The existing `scripts/switch-provider-worker-release.sh` controls only the provider worker's active symlink and service. It must not be used to switch the API release. Use the separate `scripts/switch-api-release.sh` for API release activation and rollback. The script serializes deployments with `flock`, validates the release ID and required bundle paths (`dist/server.js`, `package.json`, `package-lock.json`, `node_modules/pg`, and `migrations/`), rejects symlinks in the release tree, makes the tree root-owned/read-only, atomically replaces only the API active symlink, restarts `psz-api.service`, and waits up to 30 seconds for `/health/ready` on loopback. If readiness fails, it restores the previous managed release and verifies readiness again. It does not apply migrations, build releases, change credentials, or provision infrastructure.

Run it only after the new release has been built, tested, installed under `/opt/plague-strike-api/releases/<release-id>`, and required migrations have been applied through the separate controlled migration procedure:

```sh
sudo scripts/switch-api-release.sh <release-id>
```

The health probe assumes the documented local listener `127.0.0.1:8080`. If the host or port is changed from the example, update and review the script and its deployment checks together. The switch script is a deployment helper; its behavior still requires validation on the selected target Linux distribution before production use.

Monitor process restarts, API error rates, database connectivity, request latency and the reverse-proxy TLS boundary. A systemd `active` state proves only that the process is running; it does not prove successful player login, admission, matchmaking, provider provisioning or game-server connectivity.

## Verification boundary

The repository's deployment verifier checks the API unit, required credential declarations and non-secret environment example for static consistency. GitHub Actions can run that check on the proposed files. Static checks do not prove that systemd accepts the unit on a target distribution, that file ownership/permissions are correct on a host, that a reverse proxy is secure, or that the API can connect to a real production database.

No VPS, DNS record, TLS certificate, firewall, production database, secret, provider account or live service is created by this template.
