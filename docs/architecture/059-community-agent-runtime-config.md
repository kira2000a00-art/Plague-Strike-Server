# Community Agent runtime configuration and credential loading

Status: validated configuration loader; not a running Linux Agent daemon.

## Implemented

- `src/community-agent-runtime-config.ts` reads non-secret settings from:
  - `PSZ_COMMUNITY_AGENT_API_ORIGIN`: exact HTTPS origin, no path/query/credentials;
- `PSZ_COMMUNITY_AGENT_VERSION`: required bounded version identifier (1–64 safe ASCII characters);
  - `PSZ_COMMUNITY_SERVER_UNIT`: fixed systemd service unit name;
  - `CREDENTIALS_DIRECTORY`: systemd-provided credential directory path.
- The bearer token is read only from the fixed file `COMMUNITY_AGENT_TOKEN` inside `CREDENTIALS_DIRECTORY`. There is no environment-variable fallback for the token.
- The directory must be an absolute canonical, real directory with private permissions. The credential file is opened with `O_NOFOLLOW`, must be a regular file, private to its owner, and bounded to 256 bytes.
- Only the expected `psza_` token format is accepted. One trailing LF or CRLF is permitted; other whitespace or extra content is rejected.
- A fresh process-generation UUID is generated on each loader invocation. The daemon must call this once per process start and reuse that generation for its lifetime.
- Configuration errors expose stable error codes and do not include the token or file contents.

## Expected systemd wiring

The future Agent unit should load the token using systemd credentials, for example:

```ini
LoadCredential=COMMUNITY_AGENT_TOKEN:/etc/plague-strike/credentials/COMMUNITY_AGENT_TOKEN
Environment=PSZ_COMMUNITY_AGENT_API_ORIGIN=https://api.example.invalid
Environment=PSZ_COMMUNITY_AGENT_VERSION=0.1.0
Environment=PSZ_COMMUNITY_SERVER_UNIT=psz-community-server@instance.service
```

The example API hostname is intentionally non-routable placeholder text. Replace it only with the actual deployed HTTPS API origin. The credential source file must be provisioned securely by the operator; do not put the token in an Environment= line, .env file, repository, command-line argument or log.

## Limits

- No systemd Agent unit or credential source file is installed by this change.
- Credential rotation/enrollment and revocation workflows are not implemented.
- The loader does not validate that the configured server unit exists or that the Agent has permission to control it; the supervisor reports missing/unloaded units and deployment authorization remains a separate prerequisite.
- The loader has unit tests but has not been exercised against systemd on a Linux host. This is not production-ready.
