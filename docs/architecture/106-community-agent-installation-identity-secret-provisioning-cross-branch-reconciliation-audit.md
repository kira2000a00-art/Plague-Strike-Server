# Audit 106 — Community Agent Installation Identity, Secret Provisioning & Cross-Branch Reconciliation

**Backend branch:** `fix/community-agent-owner-api`  
**Agent branch:** `feature/community-agent-control-plane`  
**Related architecture:** Audits 069, 079, 080, 093 and 105.  
**Scope:** verify the current identity/secret-provisioning implementation state, reconcile the Backend and Go Agent enrollment contracts, and define implementation gates without duplicating the existing identity design.  
**Change class:** documentation-only. No code, cryptographic key, secret, SQL, migration, test, CI configuration, systemd unit, database or deployment was changed.

## 1. Why this audit exists

A prior audit, **079 — Community Agent Installation Identity, Secure Storage and Recovery**, already exists on the current Backend branch. It contains the target identity model, secure-storage requirements, clone/snapshot threat model and recovery contract. It must not be treated as missing or repeated.

Audit 105 subsequently rechecked the current Go Agent and Backend branches and found the enrollment request/response mismatch. Audit 106 is therefore a **delta and implementation-readiness audit**: it validates the earlier design against current branch evidence, identifies decisions that must be fixed before coding, and prevents a partial secret-storage implementation from cementing the obsolete v1 per-server identity model.

## 2. Executive result

**No installation identity or secret-provisioning implementation is present in the reviewed Agent module.** The Go module remains a transport-only HTTPS client. Its `Client` stores the bearer credential in memory, while the README explicitly says credentials are not persisted and the module is not deployable.

**The Backend v1 identity boundary remains one credential per Community Server record.** The current handler accepts a client-generated bearer token, hashes it, and returns `communityServerId` and `credentialId`; it does not accept an installation ID or public key and does not verify proof of possession.

**The Go Agent and Backend enrollment contracts are incompatible.** The Agent sends only protocol version and pairing code and expects the Backend to return a bearer secret. The Backend requires an enrollment idempotency key and client-generated bearer secret, and deliberately does not return that secret.

**The v2 target is already designed, not implemented.** Audit 080 proposes ES256/P-256 DPoP, a locally generated installation key and installation-scoped credential; Audit 093 defines the installation/child authorization boundary. Neither document is evidence of runtime support.

**Release status: BLOCKED.** Do not ship or install the Agent on community VPS hosts, and do not begin a one-off key-vault implementation against v1. First freeze the v2 identity/enrollment contract and its storage threat model.

## 3. Evidence inspected

### Backend: `fix/community-agent-owner-api`

- `docs/architecture/069-community-agent-installation-identity.md`
- `docs/architecture/079-community-agent-installation-identity-secure-storage-recovery-audit.md`
- `docs/architecture/080-community-agent-v2-enrollment-dpop-proof-of-possession-design.md`
- `docs/architecture/093-community-agent-installation-enrollment-v2-identity-binding-multi-server-authorization-contract.md`
- `docs/architecture/105-community-agent-local-durable-journal-process-supervisor-crash-recovery-audit.md`
- `src/community-agent-http-handler.ts`

### Agent: `feature/community-agent-control-plane`

- `community-agent/README.md`
- `community-agent/go.mod`
- `community-agent/internal/protocol/client.go`
- `community-agent/internal/protocol/types.go`
- `community-agent/internal/protocol/client_test.go`

The Go module declares Go 1.23 and no third-party dependencies. Its reviewed package tree contains only the protocol client/types/tests; no identity, keystore, persistence, installer, executable or supervisor package was found in that tree. This is a bounded source-tree observation, not a claim about every unreviewed branch or external deployment.

## 4. Cross-branch enrollment contract — confirmed mismatch

| Contract element | Current Backend v1 | Current Go Agent branch | Result |
|---|---|---|---|
| Protocol version | Requires string `"1"` | Sends string `"1"` | Match |
| Pairing code | Required | Required | Match |
| Enrollment idempotency key | Required UUID | Not present in DTO | **Mismatch** |
| Agent credential | Client-generated, required | Not sent | **Mismatch** |
| Enrollment response credential | Not returned | Required by response validation | **Mismatch** |
| Installation ID | Not accepted | Not present | Not implemented |
| Public key / thumbprint | Not accepted | Not present | Not implemented |
| Proof of possession | Not verified | Not generated | Not implemented |
| Child attachment scope | Credential resolves to one server | Client uses one server ID | v1 only |

Backend evidence:
- `POST /v1/community-agent/enroll` exact-key validation requires `protocolVersion`, `pairingCode`, `enrollmentIdempotencyKey`, and `agentCredential`.
- The handler validates a client-generated `psza_` token, hashes it, and passes only its digest to the Store.
- Successful response contains `communityServerId`, `credentialId`, and numeric `protocolVersion`; it does not contain `agentCredential`.

Agent evidence:
- `EnrollmentRequest` has only `protocolVersion` and `pairingCode`.
- `Client.Enroll` sends that request.
- `EnrollmentResponse` requires `agentCredential` and `heartbeatIntervalSeconds`, then rejects the response if either is absent/invalid.
- The Agent test fixture encodes the older response shape with a returned bearer token and heartbeat interval. It does not exercise the current Backend handler contract.

This is a source-level contract mismatch. No end-to-end request was executed.

### Required disposition

Do not patch only the Go DTO to send a token, or only the Backend to return a token. That would still preserve the obsolete per-child identity model and risk exposing long-lived credentials in responses.

Use the v2 contract from Audit 080/093 as the design baseline:
- one installation identity per VPS/host;
- locally generated installation ID and ES256/P-256 key pair;
- client-generated installation credential, bound to the public-key thumbprint;
- owner-authorized, one-time pairing challenge;
- separate enrollment idempotency key and per-request DPoP `jti`;
- non-secret identifiers returned by Backend;
- every operational request authorized against an explicit child attachment.

Finalize exact DTOs and shared Go/TypeScript conformance fixtures before implementation.

## 5. Identity objects must remain separate

The following values are not interchangeable:

| Object | Purpose | Secret? | Lifecycle |
|---|---|---:|---|
| `installationId` | Stable logical Agent installation identifier | No | Stable for installation lifetime; never an authenticator |
| Installation private key | DPoP proof-of-possession signing | Yes | Generate locally; rotate/revoke under explicit protocol |
| Public key / JWK thumbprint | Backend key binding | No | Versioned with key lifecycle |
| Installation access credential | Routine authentication token, bound to key | Yes | Issue/rotate/revoke independently from key |
| Enrollment idempotency key | Recover one logical enrollment after ambiguous response | Treat as sensitive operational data | One enrollment attempt; exact retry only |
| Pairing code | One-time owner-authorized enrollment capability | Yes, short-lived | Consume once; remove from pending local state after confirmed enrollment |
| Child `communityServerId` | Scope one game-server instance | No | Owner-visible record independent of Agent credential |
| DPoP `jti` | Identify one signed HTTP proof and reject replay | Not a long-lived secret | Fresh for every HTTP attempt |

Never use `installationId`, hostname, IP address, MAC address, disk serial, CPU serial or a public-key thumbprint as a bearer secret. A software-generated UUID does not prove physical host uniqueness.

## 6. Target local identity state and provisioning contract

Before the first enrollment request, Agent must durably store a pending enrollment record containing:
- installation ID;
- private key material or a protected keystore reference;
- public-key thumbprint and key version;
- client-generated installation credential;
- exact enrollment idempotency key;
- pairing secret while enrollment remains pending;
- Backend HTTPS origin and protocol version;
- immutable request fingerprint and pending/enrolled state.

The record must be committed durably before network transmission. If the response is lost, Agent retries the same logical enrollment tuple with a **fresh DPoP proof and fresh proof `jti`**. It must not generate a replacement key, credential or idempotency key merely because an HTTP response timed out.

After a successful response, Agent verifies the returned installation ID, credential ID, protocol version and key thumbprint against the pending record, then atomically promotes the record to enrolled state. Only after that durable promotion may normal heartbeat or command polling begin.

On ordinary reboot, identity must remain stable. If the state is malformed, truncated, permission-weakened, unexpectedly absent for an already-enrolled installation, or inconsistent with Backend, fail closed and require controlled recovery. Do not silently generate a new identity.

The pending enrollment record contains several secrets. Keep it separate from the command journal and diagnostics. Pairing secret should be removed only after confirmed enrollment is durably committed; credential and private key remain protected for their respective lifetimes.

## 7. Linux VPS secret protection — verified capabilities and limits

The project targets owner-operated Linux VPS hosts. systemd provides service credential mechanisms that can pass sensitive material to a service as read-only files under `$CREDENTIALS_DIRECTORY`. `LoadCredentialEncrypted=` can decrypt and authenticate encrypted credential data at service activation. systemd documents encryption keys derived from a local TPM2 device, from `/var/lib/systemd/credential.secret`, or a combination where available. See:

- [systemd — System and Service Credentials](https://systemd.io/CREDENTIALS/)
- [systemd.exec — credential settings](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)
- [systemd-creds](https://www.freedesktop.org/software/systemd/man/latest/systemd-creds.html)

Important limitations:
- `LoadCredential=` is a delivery mechanism, not by itself an encrypted-at-rest vault.
- `LoadCredentialEncrypted=` decrypts the credential before the application consumes it; application memory and process compromise remain in scope.
- TPM2-backed protection can bind encrypted credentials to the local hardware when a usable TPM2 device is available and selected. The reviewed repository does not establish that every target VPS exposes a TPM2 device.
- A host-file key stored under `/var/lib/systemd/credential.secret` is not equivalent to TPM-backed hardware binding. If an attacker can copy both encrypted credential data and the host key from a disk image, the clone may retain the ability to decrypt.
- Root or a sufficiently privileged host administrator remains inside the host trust boundary. systemd credentials do not prove resistance to a malicious VPS administrator.
- The Agent must not assume `$CREDENTIALS_DIRECTORY` exists or that TPM2 is available; it must validate its runtime environment and follow an explicit supported fallback policy.

**Decision not made:** systemd encrypted credentials are a viable Linux integration candidate, but this audit does not approve a single storage backend for all VPS providers. Before implementation, define minimum systemd version, TPM2 optional/required policy, host-key fallback policy, service account, filesystem permissions, backup behavior, and what happens when credentials cannot be decrypted after migration or restore.

## 8. Clone-safe provisioning and recovery invariants

Golden image:
1. Build image with Agent software only.
2. Do not enroll it or generate installation keys/credentials during image creation.
3. Do not include pairing codes, pending enrollment records, enrolled identity, command journal or child process identity.
4. Provide an explicit image-preparation check that fails if any enrolled identity or secret remains.

First boot:
1. Create dedicated unprivileged Agent account and state directories.
2. Verify no enrolled identity exists.
3. Generate fresh installation ID/key/credential on the target host.
4. Persist pending enrollment before contacting Backend.
5. Enroll only after an owner supplies a valid one-time pairing capability.

Clone or restore:
- Ordinary restart/reboot must never reset identity.
- Explicit clone-reset must be a deliberate administrative action, not a heuristic based on IP, hostname or MAC address.
- Reset must revoke/fence the old installation at Backend before a copied host is permitted to manage child servers.
- A restored backup must be treated as potentially stale and reconciled against Backend before polling.
- If two copies may possess the same key, treat this as a duplicate-identity incident; do not assume the network address identifies the legitimate copy.
- A lost private key or credential cannot be reconstructed by Backend. Owner-authenticated revoke/re-pair is the recovery path.
- Do not auto-reattach children to a replacement installation until the old installation is fenced and process/command uncertainty is reconciled.

No software-only scheme can prove one physical VPS per installation when the provider supplies no trusted attestation or non-clonable hardware root. The enforceable baseline is cryptographic identity, server-side revocation, replay controls, concurrent-use detection, fencing and explicit owner recovery.

## 9. Backend identity and authorization invariants

The v2 target must preserve:
- parent installation record separate from owner-visible child server records;
- installation-scoped key and access credential;
- explicit child attachment relationship;
- authenticated owner session as the source of owner authority;
- transactional attachment check on every heartbeat, poll, ACK and result;
- child-scoped process generation, command journal, lifecycle and audit records;
- installation-level revoke/disable that fences all children without deleting child records;
- no automatic conversion of legacy v1 server credentials into installation credentials;
- no broadening of a v1 credential to sibling child servers.

Audit 080 selects DPoP ES256/P-256 as the proposed proof profile. It is not implemented in the current v1 handler. Standard DPoP binds method, target URI, issue time, proof ID, optional nonce and access-token hash; it does not automatically sign the JSON body. Do not claim otherwise or add an unreviewed custom signature scheme.

Migration ledger reconciliation from Audit 072/083 remains a prerequisite before any installation schema migration. Do not author or apply migrations as part of this audit.

## 10. Implementation sequence — do not reorder

1. **Freeze v2 identity/enrollment contract.** Finalize DTOs, routes, fields, response, retry behavior and protocol-version rules.
2. **Publish shared conformance fixtures.** Go and TypeScript must validate the same valid/invalid enrollment and DPoP vectors.
3. **Select Linux secret-storage profile.** Specify systemd minimum version, encrypted credential policy, TPM2 availability behavior and fallback threat model.
4. **Implement local identity store.** Atomic durable writes, versioned state, permission/ownership validation, symlink defenses and corruption fail-closed behavior.
5. **Implement key generation and DPoP.** ES256/P-256 only under the approved profile; protect private key; never log it.
6. **Implement enrollment state machine.** Persist pending tuple before HTTP; exact retry after uncertain response; promote only after validated response.
7. **Implement clone-preparation/reset and recovery.** Require explicit operator action and Backend fencing; ordinary reboot is not reset.
8. **Implement Backend installation/key/credential records and child attachment.** Only after migration-history reconciliation and lock-order review.
9. **Integrate Agent systemd service.** Dedicated user, credential injection, restrictive filesystem and process sandbox, bounded restart/shutdown.
10. **Run fault-injection and interoperability tests.** Include reboot, power loss, partial write, disk full, permission change, corrupt state, TPM unavailable, copied disk image, lost enrollment response, key rotation and revocation races.

Do not implement the local vault as a standalone module while the v2 DTO and Backend identity boundary remain unsettled.

## 11. Required tests and release gates

### Identity and cryptography
- Generate installation ID and ES256/P-256 key once; verify persistence across restart.
- Verify public JWK/thumbprint matches the generated private key.
- Reject malformed, replaced, truncated and permission-weakened key state.
- Verify no private key, token, pairing code or DPoP JWT appears in logs, crash reports or metrics.
- Verify DPoP method, URI, nonce, issue time, `jti`, `ath`, key binding and replay behavior.
- Verify a changed key or credential under the same enrollment idempotency key returns conflict.

### Secret provisioning
- Validate `LoadCredentialEncrypted=` on each supported systemd baseline.
- Test with TPM2 present, absent, unavailable and reset; verify documented fallback or fail-closed behavior.
- Test host-key-only encryption and explicitly demonstrate that the threat model does not claim disk-clone resistance.
- Verify credential file is visible only to the intended service context and not leaked to child game-server processes.
- Test secret rotation without logging or exposing plaintext in unit files or command lines.
- Test service restart after credential decryption failure.

### Clone and recovery
- Golden-image scan finds no enrolled identity or secrets.
- Two clones cannot silently operate as one healthy installation; concurrent use is detected/fenced.
- Clone-reset is explicit, audited and not triggered by normal reboot.
- Stale backup restore blocks polling until Backend reconciliation.
- Lost key follows owner revoke/re-pair; no backend secret recovery.
- Old installation is fenced before children are attached to replacement.

### Protocol and Backend
- Current Go client cannot pass release tests until it conforms to the current v2 contract.
- Backend rejects legacy bearer-only requests on v2 routes.
- v1 remains explicitly server-scoped during any compatibility period.
- Cross-owner child attachment is rejected transactionally.
- PostgreSQL 19 multi-replica tests prove enrollment idempotency, key revocation and replay ledger behavior.
- CI results and target VPS/systemd/TPM2 test matrix are recorded as observed evidence.

## 12. Findings

| ID | Severity | Finding |
|---|---|---|
| IDP-106-01 | Critical | Existing Agent enrollment DTO does not satisfy current Backend v1 request and expects a secret in the response that Backend intentionally omits. |
| IDP-106-02 | Critical | Agent has no durable installation identity, private-key store or credential persistence. |
| IDP-106-03 | Critical | Current Backend v1 authenticates one bearer credential directly to one child server; installation-scoped identity and multi-child authorization are absent. |
| IDP-106-04 | Critical | DPoP ES256/P-256 and key binding are proposed in Audit 080 but not implemented in the reviewed Go/Backend paths. |
| IDP-106-05 | High | A systemd credential mechanism has not been selected or tested against supported VPS/systemd/TPM2 baselines. |
| IDP-106-06 | High | Clone-safe image preparation, reset, stale-restore fencing and duplicate-identity incident handling are not implemented. |
| IDP-106-07 | High | Local enrollment retry state and key lifecycle are not durable; ambiguous enrollment cannot be recovered safely by the current Agent. |
| IDP-106-08 | High | Migration history and target database ledgers remain unreconciled; installation schema changes are blocked. |
| IDP-106-09 | Medium | Software-only identity cannot prove physical VPS uniqueness without provider attestation or non-clonable hardware. |

## 13. Acceptance criteria

This audit's implementation gate is satisfied only when:
- Backend and Agent share one versioned v2 enrollment contract and conformance fixtures.
- Agent creates and persists installation identity/key material on the target host, never in a golden image.
- Secret storage profile is selected with explicit TPM2 and fallback behavior.
- Pending enrollment state survives power loss and exact retry after an ambiguous Backend commit.
- DPoP proof verification, nonce and replay controls are implemented and tested across Backend replicas.
- Installation credentials are key-bound and installation-scoped; every operation checks child attachment.
- Clone reset, stale restore and lost-key recovery are explicit and audited.
- systemd service isolation and secret delivery pass tests on every supported Linux VPS baseline.
- No release claim is made until Go/Backend tests, PostgreSQL 19 integration and CI evidence are observed.

## 14. Verification boundary

This audit re-fetched and inspected the named source files on the named branches and confirmed that Audit 079 already exists on `fix/community-agent-owner-api`. The audit distinguishes proposed architecture from implemented source.

No Go build/test/vet, TypeScript test/typecheck/build, PostgreSQL 19 integration test, cryptographic interoperability test, filesystem permission/atomicity test, TPM2/systemd test, clone test, CI run or VPS deployment was executed. No physical host uniqueness or hardware-backed key protection is claimed. The Agent source absence claims are limited to the inspected module tree and branch.

No source code, key, secret, SQL, migration, test, CI configuration, systemd unit, database state or production resource was changed by this audit.
