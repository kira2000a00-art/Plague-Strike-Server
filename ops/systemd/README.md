# Worker systemd deployment

These units are deployment templates. They do not create a VPS, provider resources,
database, credentials, or production configuration.

## Requirements and layout

- Linux with systemd 247 or newer (LoadCredential support).
- Compiled release at /opt/plague-strike/current.
- Dedicated unprivileged account and group: psz-worker.
- Non-secret environment files under /etc/plague-strike/.
- Root-owned credential source files under /etc/plague-strike/credentials/.

Create the credential directory and restrict source-file access:

```sh
sudo install -d -o root -g root -m 0750 /etc/plague-strike/credentials
sudo chown root:root /etc/plague-strike/credentials/*
sudo chmod 0600 /etc/plague-strike/credentials/*
```

Create each credential file using your secret manager or a secure provisioning
procedure. Never put secret values in this repository, the .env files, shell
arguments, or deployment logs.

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

The worker configuration reader accepts exactly one source for a value:
direct environment variable, absolute NAME_FILE path, or
CREDENTIALS_DIRECTORY/NAME. Supplying more than one source is rejected.
The systemd units use LoadCredential=; secret values are not placed in
the worker process environment. DATABASE_SSL_CA_FILE may point to a PEM CA
file when private database CA validation is required.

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

CI validates unit syntax and deployment-template assertions. It does not
validate a real host, real secret manager, provider adapter, production database,
or live process restart. Perform a controlled restart/recovery test after the
target VPS and provider integrations have been selected.
