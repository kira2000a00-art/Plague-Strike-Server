# Worker systemd deployment

These units are deployment templates. They do not create a VPS, provider resources,
database, credentials, or production configuration.

## Requirements and layout

- Linux with systemd 247 or newer (LoadCredential support).
- Compiled release at /opt/plague-strike/current.
- Dedicated unprivileged accounts; most workers use psz-worker, while the
  process bootstrap worker uses its own psz-bootstrap account and group.
- Non-secret environment files under /etc/plague-strike/.
- Root-owned credential source files under /etc/plague-strike/credentials/.

Create the common credential directory and restrict source-file access:

```sh
sudo install -d -o root -g root -m 0750 /etc/plague-strike/credentials
sudo find /etc/plague-strike/credentials -mindepth 1 -type d -exec chown root:root {} + -exec chmod 0700 {} +
sudo find /etc/plague-strike/credentials -type f -exec chown root:root {} + -exec chmod 0600 {} +
```

Create each credential file using your secret manager or a secure provisioning
procedure. Never put secret values in this repository, the .env files, shell
arguments, or deployment logs.

## Process Bootstrap Worker isolation

The bootstrap worker uses a dedicated OS identity so compromise of this worker
does not automatically share the identity of the other worker processes:

```sh
sudo useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin psz-bootstrap
sudo install -d -o root -g psz-bootstrap -m 0750 /etc/plague-strike
sudo install -d -o root -g root -m 0700 /etc/plague-strike/credentials/psz-server-bootstrap
sudo install -o root -g root -m 0600 /dev/null /etc/plague-strike/credentials/psz-server-bootstrap/DATABASE_URL
sudo install -o root -g root -m 0600 /dev/null /etc/plague-strike/credentials/psz-server-bootstrap/SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64
sudo install -o root -g psz-bootstrap -m 0640 /dev/null /etc/plague-strike/server-process-bootstrap-worker.env
# Optional: public database CA certificate, readable by the bootstrap service.
sudo install -d -o root -g psz-bootstrap -m 0750 /etc/plague-strike/ca
sudo install -o root -g psz-bootstrap -m 0640 /dev/null /etc/plague-strike/ca/database-ca.pem
```

Populate the two credential files through the host's approved secret-management
procedure. If a private database CA is required, place its public certificate
in `/etc/plague-strike/ca/database-ca.pem` and set
`DATABASE_SSL_CA_FILE` in the environment file. Do not place the CA certificate
inside the root-only credential directory: the worker reads the CA file
directly and must be able to traverse its parent directory. The database URL must use the dedicated
`psz_server_bootstrap_login` role. The environment file contains non-secret
settings only. The adapter module must be installed as trusted root-owned code
that `psz-bootstrap` can read but cannot modify.

## Credential names by worker

| Unit | Required systemd credentials |
|---|---|
| psz-provider-worker.service | DATABASE_URL |
| psz-matchmaking-worker.service | DATABASE_URL |
| psz-provider-provisioning-worker.service | DATABASE_URL, SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64 |
| psz-server-registration-worker.service | DATABASE_URL, SERVER_ORCHESTRATOR_SERVICE_SECRET, SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64 |
| psz-server-process-bootstrap-worker.service | DATABASE_URL, SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64 |

The server registration worker also requires the non-secret
SERVER_ORCHESTRATOR_SERVICE_KEY_ID and SERVER_REGISTRATION_API_ORIGIN
in its environment file. Provider and bootstrap adapter module paths are
non-secret configuration and must point to trusted, installed code.

The generic worker configuration reader accepts exactly one source for a value:
direct environment variable, absolute NAME_FILE path, or
CREDENTIALS_DIRECTORY/NAME. The Process Bootstrap Worker additionally requires
DATABASE_URL and SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64 to come from systemd
credentials whenever CREDENTIALS_DIRECTORY is present. Missing credentials
must fail startup; environment fallback is not accepted for those two secrets.

## Install and operate

Copy the appropriate *.env.example to its corresponding
/etc/plague-strike/<worker-name>.env, then fill in non-secret deployment
settings. Install the unit files into /etc/systemd/system/ and run:

```sh
sudo systemctl daemon-reload
sudo systemd-analyze verify psz-provider-worker.service
sudo systemd-analyze verify psz-matchmaking-worker.service
sudo systemd-analyze verify psz-provider-provisioning-worker.service
sudo systemd-analyze verify psz-server-registration-worker.service
sudo systemd-analyze verify psz-server-process-bootstrap-worker.service
```

Enable and start only workers whose database, adapter module, provider
integration, and dependencies are actually configured. For each enabled unit:

```sh
sudo systemctl enable --now <unit-name>
sudo systemctl status <unit-name>
sudo journalctl -u <unit-name> -n 100 --no-pager
```

The units use Restart=on-failure and send SIGTERM for graceful shutdown.
A restarted process reads a newly provisioned systemd credential directory and
generates a fresh process/worker identity at startup. Database leases and
idempotency remain the application's recovery mechanism; a systemd restart by
itself is not proof that a provider operation or game server recovered
successfully.

The Process Bootstrap Worker allows 360 seconds for graceful shutdown because
its configured per-operation timeout can reach 300 seconds. The adapter must
honor AbortSignal so in-flight operations can stop cooperatively.

CI validates unit syntax and deployment-template assertions. It does not
validate a real host, real secret manager, provider adapter, production database,
or live process restart. Perform a controlled restart/recovery test after the
target VPS and provider integrations have been selected.
