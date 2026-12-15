# Research 027 — Secrets, Cryptographic Key Management, Rotation and Compromise Response

**Project:** Plague-Strike Zombie (PSZ)  
**Status:** research and architecture proposal only; no production secret manager, key registry, rotation job, deployment secret, or runtime change created  
**Backend baseline audited:** branch head bb4e0c94c5d6a913a4247736bd41f7e5f268bfb2  
**Engine baseline:** Unreal Engine 5.8 remains fixed.  
**Scope:** Node.js/PostgreSQL backend, future matchmaking/control plane, Steam/EOS provider credentials, admission signing, service-to-service authentication, and future UE Dedicated Server workload identity.

## 1. Executive findings

The repository already contains several security primitives that consume secrets, but it does not contain an operational secrets-management system.

Implemented source-level controls include:
- required environment-variable configuration and startup validation;
- minimum 32 UTF-8-byte checks for selected peppers/secrets;
- .env and .env.* ignored by Git, with .env.example explicitly allowed;
- Steam Publisher Web API key injection into a server-only verifier;
- HMAC-SHA-256 service-request signer/authenticator with key IDs, per-principal permissions, timestamp validation, constant-time comparison and shared PostgreSQL nonce replay protection;
- ES256 admission-grant signing/verifying adapters with fixed algorithm, issuer/audience/type checks and optional kid.

The following are **not implemented or not evidenced** in the audited tree:
- managed secret storage or workload identity to retrieve secrets;
- production secret access policies, operator roles, approvals or access audit;
- automated or documented per-secret rotation runbooks;
- service-request HMAC key registry wired into the production API bootstrap;
- ES256 verifier key ring or public-key overlap/retirement workflow;
- automated revocation/compromise orchestration;
- secret scanning or push protection configuration in the inspected CI workflow;
- production KMS/HSM integration, key backup/recovery policy or environment separation;
- a tested reload/restart protocol for secrets changed while a process is running.

**Decision recommendation:** adopt a provider-neutral secret lifecycle contract first. Select a cloud secret manager/KMS only after the hosting provider and deployment model are chosen. Do not choose AWS Secrets Manager, Vault, GCP Secret Manager or another vendor by implication in this document.

## 2. Repository audit and evidence

Audited files at commit bb4e0c94c5d6a913a4247736bd41f7e5f268bfb2:

- src/server-config.ts
- src/server.ts
- src/postgres-api-runtime.ts
- src/steam-ticket-verifier.ts
- src/service-request-auth.ts
- src/postgres-service-request-nonce-store.ts
- src/jose-admission.ts
- src/server-config.test.ts
- src/service-request-auth.test.ts
- src/jose-admission.test.ts
- migrations/003_service_request_nonces.sql
- .gitignore
- .github/workflows/ci.yml
- docs/architecture/003-jose-admission-grants.md
- docs/architecture/006-service-to-service-authentication.md
- docs/architecture/022-api-process-bootstrap.md

### 2.1 Environment configuration

parseServerEnvironment() requires:
- DATABASE_URL
- DATABASE_SSL and optional DATABASE_SSL_CA
- PUBLIC_ORIGIN, ALLOWED_ORIGINS
- STEAM_PUBLISHER_API_KEY, STEAM_APP_ID
- SESSION_BINDING_PEPPER
- CSRF_SECRET
- STEAM_RATE_LIMIT_PEPPER
- SESSION_RATE_LIMIT_PEPPER
- ACCOUNT_LINK_RATE_LIMIT_PEPPER

Selected secret values must contain at least 32 UTF-8 bytes. This is a length validation, not proof that values were generated with 256 bits of entropy. The parser does not identify a secret manager, retrieve versioned values, rotate credentials, or verify provider-side revocation.

The Steam Publisher key is required but the parser only checks that it is non-empty; it does not validate the key with Valve during startup. STEAM_APP_ID is configuration/identifier data, not a secret.

src/server.ts constructs a PostgreSQL pool and runtime from the parsed values. It does not load a key ring, subscribe to secret-version changes, reload credentials, or orchestrate a safe rolling restart. The process shuts down on SIGINT/SIGTERM and closes the HTTP listener and pool.

### 2.2 Git and CI controls

.gitignore excludes .env, .env.*, logs, backups and build outputs, and explicitly permits .env.example. This reduces accidental local-file commits but does not prevent a developer from force-adding a secret, committing a credential in another file, or exposing it in Git history.

The inspected .github/workflows/ci.yml performs checkout, Node setup, locked dependency installation, type-check, build, tests, and PostgreSQL backup/restore. It does not include a dedicated secret scanner, secret scanning policy gate, or an explicit credential-leak test stage in the visible workflow. GitHub repository-level secret scanning/push protection settings were not verified by this source audit.

### 2.3 Steam Publisher credential

SteamTicketVerifier receives publisherApiKey at construction and sends it only to Valve's fixed AuthenticateUserTicket endpoint. The verifier has bounded timeout and response parsing, and its documentation says the Publisher key must never be placed in a client.

The current API runtime composes one Steam verifier with the configured Publisher key. No dual-key overlap, Valve key replacement procedure, provider-side revocation check, or post-rotation health gate is implemented in the repository.

### 2.4 HMAC service-to-service keys

createServiceRequestSigner() and createServiceRequestAuthenticator() support:
- key ID;
- secret of at least 32 bytes;
- stable principal ID and receiver-owned permissions;
- HMAC-SHA-256 over version, key ID, method, exact request target, timestamp, nonce and body digest;
- constant-time signature comparison;
- bounded clock skew;
- shared atomic nonce claim in PostgreSQL;
- fail-closed behavior when nonce storage is unavailable.

The key registry is supplied as an in-memory configuration object. The audited production API bootstrap does not wire this authenticator into an internal route or provide a production key registry. Architecture document 006 describes a new key ID overlap procedure, but no key provisioning, staged rollout or retirement automation is present.

The shared nonce table is replay protection, not a secret store and not a key revocation list.

### 2.5 ES256 admission signing keys

createJoseAdmissionGrantIssuer() imports one PKCS#8 private key; the verifier imports one SPKI public key. The signer can emit an optional kid, but the verifier is constructed with one preconfigured public key and does not select among a key ring.

Architecture document 003 explicitly states that production key generation, storage, access control, rotation, revocation and audit logging are open. It also states that the UE 5.8 Dedicated Server verifier is not implemented or built.

### 2.6 What the tests prove

The inspected tests cover configuration parsing, minimum secret length, HMAC integrity/replay/permissions/timestamp behavior, and JOSE signature/type/audience/lifetime behavior. Test secrets and generated keys are local test fixtures.

They do not prove production secrets are generated securely, stored in a vault, inaccessible to CI, rotated, revoked, reloaded, or recovered after compromise.

## 3. PSZ secret inventory and classification

This is an initial inventory derived from the audited source and documented future architecture. It is not a list of actual live production credentials.

| Secret / key class | Current status | Consumer / purpose | Rotation and incident impact |
|---|---|---|---|
| PostgreSQL application credential (DATABASE_URL) | Required runtime config | Backend database access | Rotate DB role credential; overlap or coordinated pool restart required. Exposure may permit data read/write depending on DB role. |
| Steam Publisher Web API key | Required runtime config | Backend Steam ticket verification | Replace/revoke through Valve's supported partner process; verify new key before removing old where provider allows. Exposure can enable unauthorized use of privileged Publisher API access. |
| Session binding pepper | Required runtime config | Session token binding/storage derivation | Requires explicit session continuity plan; naive replacement may invalidate existing session verification. |
| CSRF secret | Required runtime config | CSRF token verification | Coordinate token lifetime and active sessions; immediate replacement may invalidate in-flight CSRF tokens. |
| Steam auth rate-limit pepper | Required runtime config | Pseudonymous client-key derivation for rate limiting | Rotation changes derived buckets and may reset/fragment rate-limit continuity; not an authentication credential. |
| Session rate-limit pepper | Required runtime config | Pseudonymous rate-limit key derivation | Same continuity concern; preserve abuse controls during transition. |
| Account-link rate-limit pepper | Required runtime config | Pseudonymous rate-limit key derivation | Same continuity concern; preserve abuse controls during transition. |
| Service-to-service HMAC key(s) | Auth library implemented; production registry not wired in audited runtime | Trusted backend-to-backend calls | New key ID and bounded overlap; remove old key after all callers migrate. Compromise permits requests within that key's principal permissions. |
| ES256 admission private key | Adapter implemented; production key delivery/registry not implemented | Signs short-lived admission grants | New key pair, publish trusted public key to verifiers, overlap verification, stop signing with old key, retain old public key only for bounded token verification. Private-key compromise permits forged grants until trust is withdrawn. |
| ES256 public verification key(s) | Static verifier config in adapter | Validates admission grants | Public key is not confidential, but integrity/distribution is critical. Unauthorized replacement can permit forged-token acceptance. |
| EOS credentials / provider secrets | Future candidate; not shown wired into runtime | Potential EOS Connect/server integration | Do not provision until provider/service scope is chosen. Follow provider-specific rotation/revocation. |
| Hosting workload identity / cloud credentials | Not present in inspected backend tree | Future server fleet/control plane | Prefer short-lived workload identity over long-lived static cloud keys. Scope per service/workload. |
| TLS certificate private keys | Deployment responsibility, not in backend source | Reverse proxy / public API TLS | Automated renewal and certificate revocation/replacement are deployment controls. |
| CI deployment credentials | Not evidenced in current CI workflow | Future deployment pipeline | Prefer OIDC/workload federation and short-lived tokens; no long-lived production secret in pull-request CI. |

### Classification

- **Critical signing/authorization secrets:** ES256 admission private key, service-to-service HMAC keys, Steam Publisher key, database write credential.
- **Session/security derivation secrets:** session binding pepper, CSRF secret.
- **Abuse-control derivation secrets:** rate-limit peppers.
- **Public integrity material:** ES256 public verification keys, certificates' public chain.
- **Future provider/workload credentials:** EOS, cloud/fleet, CI deployment identities.

A public key is not secret, but it remains security-sensitive configuration: its provenance, integrity and trusted distribution must be protected.

## 4. Lifecycle policy

Every production secret/key must have a record with:
- immutable secret identifier and version/key ID;
- owner service and accountable operational owner;
- environment and workload audience;
- purpose, privilege scope and data classification;
- source/provider and provisioning method;
- generation method and creation timestamp;
- activation timestamp and current status;
- consumers and dependency map;
- rotation method and tested rollback/forward-recovery plan;
- revocation mechanism and maximum revocation latency;
- next review/rotation trigger (risk-based, not arbitrary universal expiry);
- audit references for access, change, rotation and revocation.

Required lifecycle states:
1. planned
2. generated
3. staged
4. active
5. overlap (old and new accepted for a controlled migration only)
6. retired (not accepted for new operations; retained only if verification/decryption policy requires it)
7. revoked
8. destroyed

Do not treat a secret-manager version expiry as proof that the upstream service credential is revoked. The backing provider must reject it, or the orchestration system must explicitly revoke it there.

## 5. Generation and storage requirements

- Generate random symmetric secrets using a cryptographically secure random number generator (CSPRNG), not human-selected strings, timestamps, UUIDs intended for non-secret identifiers, or repeated patterns.
- Generate asymmetric signing keys in a trusted cryptographic environment. Prefer non-exportable KMS/HSM-backed signing where it is compatible with the UE Dedicated Server verification design; if a private key must be exported as PEM, protect it as a high-impact secret and document its exposure surface.
- Never commit real secrets, include them in sample files, paste them into issue/PR text, or place them in game clients.
- Keep development, test, staging and production credentials distinct. A test credential must not authenticate to production.
- Use a separate identity/credential per workload and per environment; do not share one broad admin key among API, matchmaker, fleet manager and CI.
- Apply least privilege to secret reads and secret administration. Workloads may read only the exact secret versions they require; ordinary application roles must not create, rotate or revoke credentials.
- Prefer short-lived workload identity/federation to static cloud credentials when the selected provider supports it.
- Encrypt secrets at rest and in transit using the selected platform's supported KMS/envelope-encryption controls.
- Secret values must not appear in logs, traces, metrics labels, crash reports, CI output, support tickets or telemetry.
- Keep secret values out of command-line arguments where process listings or shell history can expose them.
- Avoid broad human access to production plaintext. Use audited break-glass access for exceptional recovery only.

## 6. Rotation patterns by key type

There is no single safe rotation procedure for every credential. The rotation plan must match the consumer and the upstream provider's ability to accept overlapping credentials.

### 6.1 Dual-credential rotation

Use when the provider and consumer support concurrent credentials:
1. Generate a new credential with the same narrowly scoped permissions.
2. Store it as a pending version with a distinct version/key ID.
3. Configure the verifier/consumer to accept old and new credentials.
4. Move one consumer or a small canary workload to the new credential.
5. Verify authentication, authorization, error rates and audit records.
6. Migrate remaining consumers.
7. Stop issuing/signing with the old credential.
8. Wait only for the documented overlap window (bounded by token/session lifetime and propagation delay).
9. Revoke the old upstream credential and remove it from active configuration.
10. Verify old credential use is rejected and alert if any old-key attempt continues.

Never leave overlap open-ended. Both credentials should map to the same stable principal and permission set when rotating a service identity key; a new key must not silently gain broader privileges.

### 6.2 Single-credential provider rotation

If the provider allows only one active credential:
1. Confirm the provider's documented replacement semantics and outage behavior.
2. Prepare an independent break-glass route and rollback/forward recovery plan.
3. Stage the replacement in secret storage without promoting it to consumers.
4. Execute provider-side replacement through an authorized operator/workflow.
5. Validate the new credential against the provider and the PSZ integration.
6. Promote the new secret and reload/restart dependent processes.
7. Confirm old credential rejection, then close the incident/change record.

If the provider invalidates the old credential immediately, do not pretend zero-downtime rotation is possible. Schedule a controlled maintenance window if necessary.

### 6.3 Session binding and CSRF secrets

These are not interchangeable with ordinary API keys.
- Determine exactly which persisted values or live tokens depend on the secret.
- For session binding, design either a versioned derivation scheme (with bounded old-version verification) or a planned session invalidation/re-authentication event. Do not silently replace the pepper and assume existing sessions remain valid.
- For CSRF, account for the lifetime of existing session-bound CSRF tokens. A key ring with versioned tokens may allow a bounded overlap; otherwise invalidate tokens and require safe regeneration.
- Preserve independent secrets for session binding and CSRF; never reuse one secret across purposes.

### 6.4 Rate-limit peppers

Rate-limit peppers protect pseudonymous bucket derivation; they are not login credentials.
- Rotation may change the hash for every client/account bucket and effectively reset existing counters.
- If a transition is required, consider dual-read or a bounded migration of old/new derived keys; do not persist raw IP addresses or provider identifiers just to preserve buckets.
- Define abuse-risk acceptance and monitor request spikes during rotation.
- Never weaken rate limits globally just to make key rotation convenient.

### 6.5 ES256 admission signing keys

Recommended target design:
- signer has access to the active private signing key only;
- each key pair has an immutable kid;
- verifier has a pinned, explicitly configured key ring of trusted public keys;
- signer selects one active kid; verifier never fetches a key URL or trusts token-controlled jku/x5u;
- new public key is deployed to every verifier before the signer begins using the new private key;
- verifier accepts old and new public keys only for the maximum grant lifetime plus bounded clock skew and rollout propagation;
- signer stops using the old key, then old public key is removed after all legitimate old grants have expired;
- if private key compromise is suspected, remove the compromised public key immediately and reject all grants signed by it, even if valid grants are disrupted.

The existing JOSE adapter does not implement this key ring. This section is a proposed target, not current behavior.

### 6.6 HMAC service-to-service keys

The existing HMAC library already includes a keyId and supports a receiver-side key map.

Recommended operational procedure:
- receiver deploys new key ID and secret mapped to the same stable principal and exact permissions;
- caller switches to the new key ID;
- receiver monitors old/new key usage without logging secret values or signatures as credentials;
- after all callers have moved and the overlap window expires, receiver removes the old key;
- on compromise, revoke the old key ID immediately and issue a replacement; do not wait for routine rotation.

The production API bootstrap currently does not wire this service authenticator/key map. Do not claim this procedure is operational until a deployed caller/receiver integration and tests exist.

## 7. Revocation and compromise response

Treat suspected exposure as an incident. Prioritize containment over preserving uninterrupted service when a credential can authorize privileged actions.

### 7.1 Immediate response sequence

1. Declare incident severity based on credential privilege, exposure scope and evidence of use.
2. Identify exact secret ID/version/key ID, affected environments, consumers, permissions and exposure window.
3. Restrict access to the affected secret store/role and stop new deployment or issuance using the credential.
4. Revoke the credential at the upstream provider or remove its trust at every verifier.
5. Generate and distribute a replacement through the approved secure path.
6. Restart/reload affected workloads and verify they use the replacement.
7. Search logs, traces, crash dumps, CI output, artifacts, tickets and repository history for exposure; restrict access and preserve incident evidence.
8. Review authentication/provider/API audit records for unauthorized use during the exposure window.
9. Invalidate dependent sessions/tokens/grants if their security depends on the compromised key.
10. Confirm old credential rejection and monitor attempted reuse.
11. Document root cause, affected data/actions, remediation and follow-up controls.

Do not assume deleting a secret from the latest Git tree revokes it. If it was committed, treat it as compromised, rotate/revoke it, and follow a deliberate repository-history remediation plan. Rewriting Git history alone does not make an exposed credential safe.

### 7.2 Credential-specific containment

- **Steam Publisher key:** replace/revoke using Valve partner controls; monitor ticket-verification errors and any provider-side key usage evidence available.
- **Database credential:** disable/rotate the affected DB role, inspect database audit/connection records, revoke active sessions as supported, and verify least-privilege permissions.
- **HMAC key:** remove its key ID from the receiver's trusted key registry; investigate calls authorized by its principal; rotate dependent service credentials if the caller host was compromised.
- **ES256 private key:** remove the compromised kid from every verifier trust set. Do not merely generate a new private key while verifiers continue trusting the compromised public key.
- **Session binding pepper:** assess session-store design and invalidate affected sessions if continuity cannot be safely preserved.
- **CSRF secret:** invalidate/rotate CSRF token generation and verification together; do not disable CSRF as a workaround.
- **Rate-limit pepper:** assess bucket reset implications and watch for abuse spikes; this is generally a different severity from authentication-key compromise.
- **TLS private key:** replace certificate/key through the TLS termination layer and follow CA revocation/reissue procedures where indicated.

## 8. Access control and audit

Separate roles:
- **Workload consumer:** read only the exact active secret(s) needed at runtime.
- **Secret operator:** stage/rotate approved secrets but cannot grant itself broader production access.
- **Security administrator:** manage access policy and emergency revocation; separate from ordinary application deployment where practical.
- **Auditor/incident responder:** read lifecycle metadata and access events; plaintext retrieval only when explicitly required and authorized.
- **CI pull-request job:** no production secrets.
- **Production deployment job:** obtain only short-lived deployment authority or the narrow secret references needed for deployment.

Audit events should record:
- actor/workload identity;
- secret identifier and version/key ID (never the secret value);
- action (read, create, stage, promote, rotate, revoke, destroy, policy change);
- timestamp, environment and reason/change/incident reference;
- success/failure and source workload/request identity;
- approval reference for privileged manual operations.

Alert on unusual secret reads, bulk enumeration, denied access, access from unexpected workloads/environments, old key use after rotation, rotation failures and attempts to access revoked credentials.

## 9. Deployment and runtime consumption

A secret manager is not sufficient if the application cannot consume updates safely.

Before selecting the mechanism, decide:
- injection mode (workload identity/API fetch, sidecar/file, environment at process start);
- refresh interval and cache TTL;
- whether the SDK/client reads credentials once at construction;
- how to signal reload or perform a rolling restart;
- how to prevent mixed-version traffic during rotation;
- how to verify active version without exposing value;
- what happens if the secret store is unavailable at startup or refresh;
- whether already-running workloads may continue using a cached secret and for how long.

Recommended default:
- fetch/resolve production secrets through workload identity at deployment/startup;
- avoid placing secret values in deployment manifests or source-controlled configuration;
- use a controlled rolling restart for components that cannot safely hot-reload;
- fail startup if a required credential is missing or invalid;
- do not fail every live process immediately because the secret manager has a transient read outage if a still-valid cached credential can safely continue, but define a strict cache/expiry policy;
- do not keep using a credential after its upstream revocation or known compromise.

The API process currently parses environment variables once at startup. A change in an external secret store will not update its in-memory configuration unless the deployment explicitly restarts/reloads the process.

## 10. CI, repository and developer workflow

Required future gates:
- secret scanning on every pull request and default-branch push;
- push protection where available;
- scanning of Git history and build artifacts on a defined schedule;
- no production secrets in PR CI or fork workflows;
- test fixtures use obviously synthetic values only;
- prevent CI logs from echoing environment variables or command arguments containing secrets;
- secret scan findings block merge until credential revocation/rotation and finding resolution are complete;
- document the difference between removing a finding from the current tree and revoking a credential that may already have leaked.

The current CI workflow does not show a dedicated secret-scanning step. GitHub repository settings for secret scanning and push protection were not inspected; their status is unknown.

## 11. Provider-neutral architecture recommendation

Until PSZ selects its production hosting provider, define an internal abstraction with these operations:
- getSecret(secretId, versionOrStage)
- getSecretMetadata(secretId)
- stageSecretVersion(secretId, version)
- promoteSecretVersion(secretId, version)
- revokeSecret(secretId, versionOrKeyId)
- recordSecretAuditEvent(event)

These are conceptual contract names, not existing APIs or source files.

Do not build a home-grown vault or store plaintext secrets in PostgreSQL. The application database may store non-secret references, key IDs, lifecycle metadata and audit records, but secret material should remain in a dedicated managed secret/key system.

Potential provider classes to evaluate later:
- cloud secret manager with KMS-backed encryption and workload identity;
- managed KMS/HSM signing for ES256 if supported by the UE server verification architecture;
- Vault-like dedicated secret service if portability/self-hosting requirements justify its operational burden.

No vendor is selected by this research. Compare actual pricing, regional availability, rotation integrations, access audit, outage behavior, key export requirements, and workload identity support after hosting architecture is selected.

## 12. Acceptance criteria before production

### Secret inventory and governance
- Every production secret/key has owner, purpose, environment, consumers, permissions, version, rotation and revocation procedure.
- No shared production credential across unrelated workloads.
- Development/test/staging/production credentials are separate.
- No secret value is present in repository, issue, PR, CI log, trace or crash artifact.

### Rotation
- Every critical credential has a tested rotation procedure.
- Dual-key consumers prove old/new overlap and old-key rejection.
- Single-key provider changes have a rehearsed outage/recovery procedure.
- Session/CSRF pepper rotation has explicit session/token impact tests.
- Rate-limit pepper rotation has abuse-continuity tests.
- ES256 key ring accepts the new key only after verifier rollout and rejects retired/compromised key IDs.
- HMAC key rotation proves principal/permission continuity and replay protection across the overlap.

### Incident response
- On-call operator can identify affected consumers and revoke a compromised credential.
- Revocation latency is measured for each credential class.
- Old credential use after revocation triggers an alert.
- Recovery is tested without exposing secret values to operators or CI logs.
- Repository leak exercise includes provider revocation, not only commit cleanup.

### Runtime and CI
- API starts with required secret references and refuses weak/missing configuration.
- Rotation/reload behavior is explicit and tested.
- CI pull-request jobs have no production secret access.
- Secret scanner is enabled and blocks newly introduced secrets.
- Backup/restore does not accidentally export plaintext secret-manager contents.

## 13. Prioritized implementation plan

1. **Inventory and runbooks:** document each currently required secret, owner, consumers, privilege and impact of replacement.
2. **Secret scanning:** add automated scanning and verify repository-level push protection settings.
3. **Choose deployment secret delivery:** only after hosting provider and deployment model are selected; prefer workload identity.
4. **Service HMAC key registry:** wire key IDs, principal permissions and secret references into the actual trusted service runtime; add rotation tests.
5. **ES256 key ring:** add trusted public-key registry and bounded overlap; keep private signing key access isolated.
6. **Steam Publisher key rotation:** document and test provider-side replacement with a controlled backend rollout.
7. **Session/CSRF/rate-limit key versions:** define compatibility and invalidation semantics before changing any pepper.
8. **Incident exercises:** rehearse leaked Steam key, leaked HMAC key, leaked ES256 private key and database credential compromise.
9. **Operational monitoring:** alert on access anomalies, rotation failures and use of retired/revoked key IDs.

No step above is claimed as implemented by this research document.

## 14. Sources

Official/primary security guidance:

1. OWASP Cheat Sheet Series — Secrets Management: https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html
2. NIST SP 800-57 Part 1 Rev. 5 — Recommendation for Key Management, General: https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-57pt1r5.pdf
3. AWS Secrets Manager — Best practices (used as a vendor example, not a PSZ provider selection): https://docs.aws.amazon.com/secretsmanager/latest/userguide/best-practices.html
4. AWS Secrets Manager — Secret versions and staging labels (vendor-specific rotation example): https://docs.aws.amazon.com/secretsmanager/latest/userguide/whats-in-a-secret.html
5. GitHub — Secret scanning documentation: https://docs.github.com/en/code-security/secret-scanning/introduction/about-secret-scanning

### Source interpretation

- OWASP recommends least privilege, automated delivery, risk-based rotation, revocation, audit and tested incident response; rotation strategy depends on whether upstream systems support concurrent credentials.
- NIST SP 800-57 defines cryptoperiod and key lifecycle considerations; compromise requires ending the affected key's authorized use.
- AWS version labels such as AWSCURRENT, AWSPREVIOUS and AWSPENDING illustrate one vendor's staging model only. They are not a PSZ design dependency.
- Secret-manager lease expiry is not automatically upstream credential revocation; the provider's enforcement behavior must be confirmed.

---

**Verification label:** source-inspected / research-only. No production secret, key, vault, KMS/HSM, rotation automation, revocation workflow, CI secret scanner, runtime key ring, provider credential change or live deployment test was created or executed by this document.
