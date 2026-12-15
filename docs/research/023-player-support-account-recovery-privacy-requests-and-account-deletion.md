# Research 023 — Player Support, Account Recovery, Privacy Requests and Account Deletion

**Project:** Plague-Strike Zombie (PSZ)  
**Repository:** \`kira2000a00-art/Plague-Strike-Server\`  
**Branch:** \`research/steamworks-backend-scope-audit\`  
**Status:** Research and architecture proposal; not an implementation specification approved for production  
**Engine constraint:** Unreal Engine 5.8 remains the pinned target. This document concerns backend and web-service architecture; it does not claim UE 5.8 client work has been tested.

## 1. Purpose and scope

This document defines a proposed player-facing support and privacy-request capability for a cross-platform game with a PSZ-canonical account. It covers:

- general support intake and case lifecycle;
- account access recovery and suspected account compromise;
- authenticated and unauthenticated privacy-rights requests;
- account deletion request, verification, execution and completion;
- data export and correction workflows;
- support-agent permissions, auditability, abuse prevention and evidence handling;
- coordination with Steam, Google Play, Apple, EOS and other providers where relevant.

It does **not** implement a helpdesk, ticket database, account recovery, MFA, data export, deletion worker, platform revocation, or legal workflow. It does not select a SaaS ticketing vendor. It does not change the published legal pages.

### 1.1 Relationship to adjacent research

This document has deliberate boundaries:

- Research 016 owns player session lifecycle and reconnect semantics. This document defines support/recovery operations that may revoke sessions but does not redesign normal session renewal.
- Research 019 owns friends, blocking, presence and party invitations.
- Research 020 owns player notifications and push delivery. Recovery/deletion notifications should use that future delivery capability, but critical security notices must have a durable fallback and cannot depend solely on push.
- Research 021 owns public game news, maintenance and service status.
- Research 022 owns player reports, moderation cases, sanctions, appeals and evidence governance. A support contact about a sanction must route into the relevant restricted moderation/appeal workflow; support staff must not silently reverse a global sanction.
- Research 024 (if created later) should not duplicate the account-security architecture in Research 022/earlier account-security research; this document consumes the existing recovery and session-security findings.
- Existing Privacy Policy and Account Deletion pages remain separate public legal/support artifacts. This document is an internal backend design proposal, not a replacement legal notice.

## 2. Verified current state

The audit below is limited to the current \`main\` source and the public GitHub Pages files fetched during this research. It is not a claim about uncommitted local work or services outside these repositories.

### 2.1 Backend repository

Inspected files and migrations include:

- \`src/api-http-application.ts\`
- \`src/postgres-api-runtime.ts\`
- \`src/session-service.ts\`
- \`src/session-http-handler.ts\`
- \`src/postgres-session-store.ts\`
- \`src/account-identity-link-http-handler.ts\`
- \`src/account-identity-linking.ts\`
- \`src/postgres-account-identity-link-store.ts\`
- migrations \`001\` through \`014\`, including \`009_account_sessions.sql\` and \`011_canonical_accounts.sql\`
- repository \`README.md\` and the \`src/\` and \`migrations/\` directory listings.

Observed facts:

1. The API router currently mounts Steam authentication at \`/v1/auth/steam\`, session routes under \`/v1/session/\`, and provider-link routes under \`/v1/account-links/\`. It does not mount support, recovery, privacy-request, export or account-deletion routes.
2. The PostgreSQL runtime composes Steam ticket verification, Steam account storage, PSZ session services, account-linking and PostgreSQL rate limiters. Its account-link provider list is currently \`["steam"]\`; no Google, Apple or EOS identity verifier is wired in this runtime.
3. The session service issues opaque random session tokens and stores their SHA-256 digests, not raw tokens. It supports authentication, idle extension, token rotation and revocation of the presented session. The inspected interface does not expose account-wide session enumeration or account-wide revoke-all.
4. The current session HTTP handler exposes \`POST /v1/session/extend\`, \`POST /v1/session/rotate\` and \`POST /v1/session/revoke\`. These are current-session operations, not a complete account security centre.
5. The account-linking flow uses an authenticated session-bound, expiring, single-use challenge and audit persistence. It is not an account recovery or deletion workflow.
6. The canonical \`accounts\` table is referenced by identity and session records. Migration 011 adds foreign keys with \`ON DELETE RESTRICT\` for platform identities and sessions. A naive \`DELETE FROM accounts\` would therefore fail while dependent rows exist; more importantly, deleting only the account row would not constitute a complete, reconciled data-erasure workflow.
7. The inspected migration tree ends at \`014_dedicated_server_registry.sql\`. No support-ticket, privacy-request, export-job, recovery-challenge, deletion-request, deletion-outbox or deletion-audit migration was present in that tree.
8. The repository README describes an initial backend foundation and does not document a player-support or privacy-request service.

**Current implementation status:** no support case intake, recovery, account-wide session revocation, privacy request management, data export, account deletion API, deletion worker, or provider token revocation was found in the inspected backend source. Do not describe any of these as available features.

### 2.2 Public Support page

The current public Support page is multilingual (English, Russian, Ukrainian, German, Chinese and Arabic) and explicitly labels the project as pre-release. It states that the page currently provides an email contact, not a live ticketing system, and does not guarantee a response time.

It publishes the support email address and asks users to include relevant context such as nickname, platform, issue description, reproduction steps, approximate date/time and time zone, game version, device/OS and useful screenshots/video. It links to the Account Deletion page and Privacy Policy.

The page explicitly tells users not to email passwords, one-time verification codes, recovery codes or full payment-card details, and says support does not need a password.

### 2.3 Public Account Deletion page

The current page is a request-preparation interface, not a connected deletion system. It collects a nickname, account ID/SteamID, platform/store and reason, then constructs a \`mailto:\` URL. It depends on the visitor's email client to create/send the message. It does not submit to a backend API, authenticate the account, verify ownership, create a durable case ID, display server-side status, or execute deletion.

The platform choices currently displayed are Steam (PC), Android (Google Play) and iOS (App Store). The existence of those choices does not prove that the corresponding game authentication or account integrations have been implemented.

### 2.4 Public Privacy Policy

The fetched pre-release Privacy Policy says support correspondence sent to the published support email is generally retained for 12 months after the relevant request is closed, with exceptions for unresolved disputes, suspected fraud/security incidents, legal obligations and legal claims. It also says the developer must periodically review the mailbox and carry out deletion or anonymisation; the email provider does not automatically enforce that retention rule.

The policy states that an official request procedure and identity-verification method must be established before launch. It does not claim an operational privacy-request portal or working account-deletion system exists today.

**Important consistency requirement:** if the actual support workflow, processors, retention periods, data categories or deletion process change, the public policy and store disclosures must be reviewed and updated before the changed processing is launched. Do not silently treat the current email-retention statement as a retention schedule for future tickets, evidence, account records, backups or exports.

## 3. Product and trust principles

1. **One canonical PSZ account.** Support and privacy cases attach to the canonical PSZ account only after reliable account ownership verification. Platform identifiers are linked evidence, not interchangeable account IDs.
2. **Do not ask for secrets.** Never request passwords, raw session tokens, Steam auth tickets, OAuth access/refresh tokens, MFA secrets, recovery codes or full payment-card details through email or a ticket body.
3. **Least privilege.** Support staff receive only the minimum case and account metadata required for their assigned task. Access to sanctions, evidence, payment records or identity documents is separately permissioned.
4. **No email-only proof of ownership.** A message sent from an address, a display nickname, a public Steam profile, a purchase receipt screenshot or knowledge of an account identifier is not, by itself, sufficient proof for a high-impact recovery or deletion action.
5. **Fail closed.** If ownership, legal authority, account mapping or deletion scope cannot be established, do not execute irreversible actions. Keep the case pending, explain the next safe step, and escalate.
6. **Separate request from execution.** Receiving a request is not the same as approving it; approval is not the same as completed deletion; a queued job is not proof that every processor and backup has been reconciled.
7. **No silent account freeze as deletion.** A disabled or inaccessible account may be a temporary safety state, but it is not represented as deletion completed.
8. **Preserve minimal lawful security records only with a documented basis.** Erasure does not mean retaining everything. Any exception must identify the purpose, lawful basis, scope, access, review date and expiry. Do not keep an entire gameplay profile merely because a small security record must be retained.
9. **No support-agent authority over game outcomes by default.** A support agent cannot grant currency/items, alter match results, clear a sanction, change server ownership or bypass admission checks unless a separately approved capability explicitly allows it.
10. **Player-facing transparency.** Provide a case reference, current state, required next action and clear completion/partial-completion notice without disclosing internal fraud signals or another player's data.

## 4. Proposed service architecture

### 4.1 Logical components

| Component | Responsibility | Trust boundary |
|---|---|---|
| Support web intake | Public contact form and authenticated help centre | Untrusted browser input |
| Player account API | Authenticated profile/session operations | PSZ account/session authority |
| Case service | Case creation, classification, assignment, status and correspondence metadata | Restricted support domain |
| Identity verification service | Challenge issuance, proof validation and ownership confidence | Auth provider + PSZ mapping |
| Privacy request service | Access, correction, restriction, objection and erasure request lifecycle | Privacy-restricted domain |
| Export service | Produce scoped data package from authoritative systems | Sensitive export boundary |
| Deletion orchestrator | Plan and coordinate deletion across PSZ systems and providers | High-impact privileged worker |
| Provider adapters | Verify/revoke/unlink provider credentials and request provider-side actions | External processor boundary |
| Notification adapter | Send case/security/deletion updates | Best-effort delivery; durable state remains server-side |
| Audit service | Append-only administrative and workflow events | Restricted immutable record |

The components may initially be modules within one backend deployment. Logical separation is required even if physical microservices are not justified. A new service or vendor should not be introduced solely to make the diagram look distributed.

### 4.2 Authority and data flow

- The PSZ backend owns canonical account IDs, request IDs, case states, approvals, job state and the authoritative record of what PSZ has completed.
- Steam, Apple, Google and EOS remain independent identity, store or service providers. PSZ cannot claim to delete provider-held records it does not control.
- A provider unlink/revocation call and PSZ account erasure are distinct operations. Revoking an Apple Sign in with Apple token, unlinking an EOS identity, or removing a Steam mapping does not itself delete the PSZ account or every copy of PSZ data.
- The client sends intent and proof references; it never tells the server which account row to delete. The server derives the account from a verified session or a verified recovery challenge.
- Workers execute bounded, typed jobs. No arbitrary SQL, shell command or user-supplied callback URL is accepted from a case payload.

### 4.3 Initial delivery model

Recommended staged approach:

- **Pre-release:** keep the current email-based public contact and request-preparation pages truthful; use a manually controlled, access-restricted mailbox and a documented human procedure. Do not advertise a ticket portal or automatic deletion.
- **Before account-creating mobile release:** implement the minimum in-app deletion initiation path and a working external web request path, plus the actual backend workflow and store declarations required by each distribution platform.
- **After the basic flow is reliable:** add authenticated help-centre views, export automation, provider reconciliation and operational reporting.
- **Only when volume justifies it:** evaluate a third-party helpdesk processor. Complete a privacy/security and data-processing review before sending player data to it.

## 5. Support case model

### 5.1 Case categories

A controlled category set should distinguish:

- technical issue / crash / performance;
- login or account access;
- suspected account compromise;
- purchase, entitlement or refund routing;
- privacy/data request;
- account deletion;
- safety/security vulnerability;
- player conduct report or moderation appeal (route to Research 022 process);
- community-server owner/admin issue;
- general question.

Do not make a normal support ticket a parallel moderation system. For reports about another player, support can create a restricted handoff reference, but the evidence and sanction decision remain in the moderation workflow.

### 5.2 Case lifecycle

Proposed states:

\`received → identity_check (if needed) → triaged → assigned → waiting_for_player / waiting_for_provider / in_progress → resolved → closed\`

Additional terminal or exceptional states:

- \`rejected\`: invalid, abusive or out-of-scope request, with a safe explanation;
- \`duplicate\`: linked to a canonical case without losing the original audit trail;
- \`withdrawn\`: requester withdrew before irreversible execution;
- \`escalated\`: elevated to privacy, security, legal or moderation owner;
- \`reopened\`: a resolved case receives relevant new information.

State transitions must be explicit and validated server-side. A case cannot move to \`closed\` merely because an email was sent. A deletion case cannot become \`completed\` until the deletion orchestrator's completion criteria are met.

### 5.3 Suggested data model

A future schema may include:

- \`support_cases\`: opaque case ID, category, priority, state, created/updated timestamps, requester account ID nullable, verified contact channel reference, assigned role/user, due/next-action timestamps, and a minimal subject.
- \`support_case_messages\`: case ID, author type, body or encrypted object reference, created timestamp, visibility class, redaction state.
- \`support_case_events\`: append-only state changes, assignment, escalation, verification, decision and notification events.
- \`support_case_attachments\`: opaque object key, content hash, size, detected media type, scan status, retention deadline and access classification.
- \`support_case_links\`: typed references to privacy request, recovery event, moderation case or deletion request; avoid copying the entire source record.
- \`support_case_rate_limits\`: privacy-preserving account/client buckets and expiry.

These are proposed names, not existing tables. Avoid storing full email bodies and attachments in general-purpose application logs.

### 5.4 Intake and abuse controls

- Bound request body size, attachment count, attachment size and allowed media types.
- Validate file signatures rather than trusting browser-provided MIME type; scan files before staff access; store outside the web root with short-lived authorised download URLs.
- Strip active content and do not render HTML email or uploaded documents as trusted markup.
- Rate-limit by account, verified contact, trusted client network key and global abuse signals; do not rely on a single IP address as the only control.
- Use generic responses where different responses would reveal whether an account exists.
- Provide a no-attachment text path for accessibility and low-bandwidth devices.
- Never require a player to disclose another player's personal data to submit a normal issue.
- Record only the metadata needed to operate and secure the case system.

### 5.5 Support staffing and permissions

Proposed capability groups:

- \`support.case.read_assigned\`
- \`support.case.reply\`
- \`support.case.assign\`
- \`support.case.escalate\`
- \`support.account.metadata.read\`
- \`support.account.recovery.initiate\`
- \`privacy.request.read\`
- \`privacy.request.verify\`
- \`privacy.request.approve\`
- \`privacy.export.approve\`
- \`privacy.deletion.approve\`
- \`privacy.deletion.execute\`
- \`security.incident.read\`
- \`audit.read\`

No single ordinary support role should both approve and execute a high-impact manual deletion or account recovery override. Apply separation of duties, especially for staff accounts and exceptions. Use MFA and step-up authentication for privileged actions. Log every sensitive read and mutation, not only successful writes.

## 6. Account recovery and compromise response

### 6.1 Recovery scenarios

Different situations require different proof:

1. **Still signed in on a trusted device:** use a recent authenticated session plus step-up proof to add or replace a provider; notify the player and revoke sessions if a security-sensitive change is made.
2. **Lost one platform but another linked provider remains:** authenticate through the still-linked provider, require step-up verification and apply a cooling-off/risk check before removing the lost provider.
3. **Lost access to all linked providers:** open a recovery case. Do not restore access based only on nickname, account ID, public profile, or a new email address supplied in the request.
4. **Suspected account takeover:** prioritise containment; invalidate known compromised authenticators and all active sessions where warranted; freeze sensitive changes while ownership is investigated; notify established safe channels.
5. **Account merge or duplicate canonical accounts:** route to a separate high-risk review. Do not automatically merge based on matching display names, emails or device identifiers.

### 6.2 Proof and recovery factors

Preferred proof hierarchy:

- a currently authenticated, established PSZ session with a recent step-up challenge;
- a still-linked, provider-verified identity with a proof generated for this specific recovery operation;
- a previously issued recovery code or recovery factor, if PSZ later implements one;
- additional independent evidence reviewed by a trained operator under a documented risk policy.

A SteamID, account nickname, public profile URL, email sender address, purchase receipt image, IP address or device fingerprint may support investigation but must not independently authorise account transfer, provider unlink, email change, data export or deletion.

Do not invent a universal numeric confidence score. Define risk tiers and acceptable proof combinations after threat modelling and testing. The required assurance should increase with the impact of the requested action.

### 6.3 Recovery challenge design

If a recovery challenge is implemented:

- generate at least 128 bits of cryptographically secure random entropy (or a stronger standard supported by the chosen token format);
- store only a keyed digest or secure verifier, not the raw challenge;
- bind it to one canonical account candidate, one action, one verification method and one expiry;
- make it single-use and atomically consumed;
- invalidate outstanding challenges after successful recovery, account deletion initiation or a security incident;
- limit attempts and resend frequency per account and trusted client;
- use generic public responses to reduce account enumeration;
- never put tokens in analytics, URLs likely to be logged, support tickets or crash reports;
- do not let a support agent manually mark a challenge as passed without an independently recorded verification event.

The exact expiry and attempt thresholds must be selected from risk analysis and abuse testing; they are intentionally not invented here.

### 6.4 Post-recovery actions

A successful high-risk recovery should, according to the risk and action:

- revoke all active PSZ sessions, not only the session used by the attacker;
- invalidate old recovery challenges, reset links and pending provider-link challenges;
- remove unauthorised provider links or recovery methods only after ownership is established;
- require reauthentication on trusted devices;
- notify previously established contact channels that remain safe;
- preserve a minimal security audit record with reason, actor, time, proof method class and actions taken;
- provide a route to report that the recovery itself was unauthorised.

NIST SP 800-63B-4 says account recovery should trigger notification and describes recovery codes, recovery contacts and repeated identity proofing as recovery methods. OWASP advises that compromise recovery must consider still-active sessions and changed recovery factors, not just a password reset. These are design references, not a claim that PSZ is a NIST-conformant identity provider.

### 6.5 Existing session implementation gap

The current backend has per-session token rotation and revocation, but no account-wide session list or revoke-all method in the inspected session service/API. Recovery cannot safely promise "sign out everywhere" until an atomic account-scoped revocation capability and race-safe tests exist.

A future operation should:

- require a verified account context and step-up proof;
- revoke all active sessions for the canonical account in one transaction or safely bounded operation;
- invalidate outstanding refresh/rotation credentials and pending challenges;
- preserve the audit record while removing usable credentials;
- return a result that does not reveal session metadata to unauthorised callers.

## 7. Privacy requests and data export

### 7.1 Request types

The privacy workflow should support, where applicable law provides the right and the request is valid:

- access / copy of personal data;
- correction of inaccurate data;
- erasure;
- restriction of processing;
- objection to certain processing;
- portability of data where the legal conditions apply;
- questions or complaints about processing.

Do not present every right as universally applicable in every jurisdiction or every data category. The applicable controller, legal basis, territorial scope, exceptions and deadlines must be reviewed by qualified counsel for the actual launch markets.

### 7.2 Identity verification

For an authenticated account request, bind the request to the canonical account from the server-validated session and require step-up verification for sensitive exports or destructive actions.

For an unauthenticated request, use a proportionate verification process. Ask only for evidence needed to establish that the requester controls the account or is legally authorised to act for the data subject. Avoid requesting government identity documents by default. If an exceptional document check is necessary, define the lawful basis, secure channel, restricted access, deletion deadline and a non-document alternative where feasible.

Do not send a data export to an unverified email address merely because it appears in a message. Do not disclose whether a named account exists until the requester's authority has been established.

### 7.3 Export pipeline

A proposed export pipeline:

1. Create a privacy request with a stable opaque request ID and verified account binding.
2. Snapshot the requested scope and applicable date range; record the data sources queried.
3. Query authoritative PSZ stores using a server-derived account ID.
4. Request or reconcile relevant processor data where PSZ has a lawful and technically supported path.
5. Exclude other players' personal data, internal credentials, secrets, anti-abuse detection rules and privileged staff notes.
6. Generate a machine-readable archive with a human-readable manifest describing categories, sources, timestamps and omissions.
7. Encrypt the archive at rest; use a short-lived, single-purpose download grant and no public object URL.
8. Notify the verified requester through a safe channel.
9. Expire the download grant and delete the export object after a documented short retention window.
10. Record completion and the export's deletion without retaining a second copy of the exported personal data in the audit log.

Export formats should be documented and stable enough for a player to understand. A JSON archive plus a human-readable index is a reasonable candidate; final format and schema are deferred.

### 7.4 Data inventory and source ownership

The export and deletion services require a versioned data inventory. For each category, record:

- system/table/object store or external processor;
- data controller/processor role;
- purpose and lawful basis;
- account linkage key;
- data subject scope;
- retention rule and deletion mechanism;
- export representation;
- legal hold or exception handling;
- responsible owner and last verification date.

Do not infer the complete data inventory from the current backend repository. The current repository is only one part of the planned product; game clients, dedicated servers, Steam/EOS, mobile stores, analytics, crash reporting, hosting and email may create additional data flows. Each must be verified before the final policy and store disclosures are published.

## 8. Account deletion workflow

### 8.1 Required distinction

The lifecycle must distinguish:

- request received;
- ownership verification pending;
- request verified;
- review / legal exception assessment;
- deletion scheduled;
- deletion in progress;
- provider actions pending;
- PSZ deletion completed;
- processor/backup reconciliation pending;
- completed with documented limited retention;
- rejected or withdrawn.

A player-facing page must not label an account "deleted" while the account is merely disabled, queued, or waiting for a worker.

### 8.2 Proposed state machine

\`received → verifying → verified → review → approved → scheduled → executing → reconciling → completed\`

Exceptional states:

- \`verification_failed\`
- \`needs_more_information\`
- \`on_hold_legal\`
- \`partially_completed\` (only where a provider or lawful retention exception prevents full completion; explain scope)
- \`rejected\`
- \`withdrawn\`
- \`failed_retryable\`
- \`failed_manual_review\`

State transitions must be idempotent, authorised and auditable. A failed worker retry must not recreate deleted data or issue duplicate provider calls without idempotency protection.

### 8.3 Recommended sequence

1. **Intake:** create a durable request ID and acknowledge receipt without claiming approval.
2. **Ownership:** bind to an authenticated canonical account or complete an appropriate recovery-grade verification.
3. **Risk check:** detect active compromise, pending account merge, chargeback/fraud investigation, legal hold, open moderation appeal or unresolved entitlement transaction.
4. **Explain consequences:** disclose loss of profile, progression, statistics, social relationships, inventory/loadouts, entitlements and ability to access the account, to the extent these actually exist at launch.
5. **Confirmation:** require a deliberate confirmation action through a secure channel. Do not treat the email client opening a prefilled draft as confirmation.
6. **Approval:** apply a documented policy. High-risk exceptions require a second authorised reviewer.
7. **Freeze new processing:** prevent new sessions, account linking, purchases or new gameplay writes where technically available; do not confuse this temporary control with deletion.
8. **Revoke credentials:** revoke active PSZ sessions and invalidate pending challenges; call provider token revocation/unlink operations where required and supported.
9. **Delete or anonymise:** execute per-system deletion tasks using account-scoped keys and explicit data-category rules.
10. **External processors:** send supported deletion instructions to processors and retain only the minimal status/receipt needed to demonstrate the instruction.
11. **Backups:** ensure deleted data does not reappear after restore. Use tombstones/deletion ledger or equivalent reconciliation so restored backups reapply approved erasures before data becomes available.
12. **Verify:** reconcile expected data categories, dependent records, object storage and provider responses; flag omissions.
13. **Notify:** send a completion notice with what was deleted and any narrowly scoped data retained, the reason and retention period where appropriate.
14. **Expire workflow material:** delete temporary exports, identity evidence and attachments according to their own retention schedule.
15. **Audit:** retain a minimal non-secret completion record sufficient to prove the workflow occurred, subject to an independently approved retention basis.

### 8.4 Relational and event integrity

Migration 011 uses \`ON DELETE RESTRICT\` for account platform identities and sessions. This is a deliberate guard against accidental cascading loss, but it means deletion must be designed across dependent records.

Recommended pattern:

- introduce a deletion-request record and a deletion execution ledger before deleting the canonical account;
- enumerate foreign keys and non-relational stores from a maintained data inventory;
- use explicit per-category operations, not an unreviewed cascade;
- use an outbox for external provider/processor tasks;
- make every task idempotent with a stable operation key;
- retain a minimal account tombstone or keyed deletion marker only if its purpose and retention basis are documented;
- ensure backups and disaster recovery restore paths replay the deletion ledger before the restored service accepts traffic;
- prevent new account creation from accidentally reusing a deleted canonical identifier or linking old provider identities to a new account.

The exact final account-row strategy—physical deletion, anonymisation, or a minimal tombstone—is an unresolved design/legal decision. Do not preselect it without the complete schema, retention register and legal review.

### 8.5 External identity providers

- **Steam:** remove PSZ's platform identity mapping when appropriate; do not claim PSZ can delete a user's Steam account or Valve-held data. Any Steam-side account/data request is governed by Valve's own services and policies.
- **Sign in with Apple:** if used to create/link the account, implement Apple's required token revocation behavior for account deletion and handle provider errors/retries. Token revocation is not a substitute for PSZ data deletion.
- **Google:** distinguish Google identity/OAuth credentials from Google Play purchase records and Play services. Revoke/delete only the PSZ-controlled or provider-supported relationship; do not promise deletion of Google account data.
- **EOS:** distinguish unlinking an Epic Product User ID from deleting PSZ records or Epic account data. Confirm current EOS APIs, product configuration and contract before implementation.
- **Payment providers/stores:** refunds, chargebacks, tax/accounting and fraud obligations may require narrow transaction records to be retained. Retention must be justified and disclosed; do not preserve unrelated player profile data by association.

Provider calls must be retriable, bounded, authenticated server-to-server, and recorded with provider request IDs where available. A provider outage should leave a truthful \`reconciling\` or \`partially_completed\` state rather than falsely reporting success.

### 8.6 Legal holds and retained records

A legal hold must be explicit, scoped, time-bounded or periodically reviewed, approved by an authorised role, and isolated from ordinary product use. It must not become a generic reason to retain all account data.

Potentially retained categories may include a minimal fraud/security record, a transaction record required by law, or evidence necessary for a live legal claim. Whether any specific record may be retained depends on applicable law and facts. This document does not make that legal determination.

For every retained category, record: category, purpose, legal basis, exact fields, access restriction, retention start, review/expiry date, deletion trigger and player-facing explanation where legally appropriate.

## 9. Security, audit and operational controls

### 9.1 Staff authentication and administration

- Require MFA for every privileged staff account; require step-up authentication for recovery overrides, exports, deletion approval and execution.
- Use named individual staff identities; prohibit shared support logins.
- Separate case handling from privacy approval and destructive execution.
- Require dual control for manual account transfer, account merge and exceptional deletion override.
- Revoke staff access promptly on role change or departure.
- Restrict production database access; support agents must use purpose-built tools, not direct SQL.
- Use just-in-time access for exceptional sensitive records and automatically expire it.

### 9.2 Audit events

Append-only audit events should record:

- actor (player, staff identity, system worker, provider);
- action and object type/opaque ID;
- canonical account reference where justified;
- timestamp and correlation/request ID;
- old/new state or a minimal state delta;
- verification method class (never raw proof or secret);
- approval chain and reason code;
- worker attempt and provider result class;
- outcome, retry status and exception/retention reference.

Do not log raw tokens, challenge values, full attachment contents, export contents, passwords, OAuth credentials or unnecessary personal data. Protect audit records from ordinary support editing and define separate audit retention.

### 9.3 Security events and notifications

Notify users after meaningful events such as recovery, provider link/unlink, session revocation, export readiness, deletion confirmation and deletion completion. Where a contact channel may be compromised, send notices through another previously established safe channel when possible.

A push notification is not proof of delivery. The case/request state must remain queryable from an authenticated session or a secure external status path. Do not include sensitive personal data in push payload previews.

### 9.4 Abuse and denial-of-service

- Apply per-account and per-client quotas to case creation, verification attempts, recovery, export and deletion initiation.
- Use bounded queues and worker concurrency limits so one abusive account cannot starve all privacy jobs.
- Prevent duplicate submissions from creating unlimited parallel exports/deletions.
- Protect support attachments from malware and parser exploits.
- Use generic unauthenticated responses to prevent account enumeration.
- Alert on repeated recovery attempts, provider-link churn, suspicious staff access and mass deletion submissions.
- Do not reject legitimate privacy requests solely because a user is on a shared network or has a privacy-preserving IP address.

### 9.5 Incident handling

A suspected compromise of the support mailbox, helpdesk vendor, export bucket, deletion worker or staff identity must trigger a security incident process. Revoke affected credentials, suspend risky workflows, preserve a narrowly scoped incident record, assess affected data subjects and follow applicable notification duties. Research 013 owns broader incident response and disaster recovery; this section defines the support/privacy-specific triggers.

## 10. API and job design proposal

No route names below currently exist. They are candidates for a later implementation plan.

### 10.1 Player-facing routes

| Candidate route | Purpose | Required controls |
|---|---|---|
| \`POST /v1/support/cases\` | Create a general case | body limits, rate limit, category allowlist, anti-enumeration |
| \`GET /v1/support/cases\` | List caller's cases | canonical account from session, pagination |
| \`GET /v1/support/cases/{caseId}\` | Read caller's case | account ownership check, field visibility |
| \`POST /v1/support/cases/{caseId}/messages\` | Add a reply | ownership, CSRF for cookie sessions, rate limit |
| \`POST /v1/account/recovery/challenges\` | Start recovery | generic response, abuse controls, action binding |
| \`POST /v1/account/recovery/verify\` | Complete proof | one-time challenge, atomic consume, rate limit |
| \`POST /v1/account/sessions/revoke-all\` | Revoke all sessions | verified account, step-up, audit |
| \`POST /v1/privacy/requests\` | Submit privacy request | type allowlist, account binding or verification workflow |
| \`GET /v1/privacy/requests/{requestId}\` | Read request status | verified requester ownership |
| \`POST /v1/privacy/requests/{requestId}/confirm\` | Confirm destructive request | short-lived action-bound challenge |
| \`POST /v1/privacy/exports\` | Request export | step-up, scoped data inventory, quota |
| \`GET /v1/privacy/exports/{exportId}\` | Obtain short-lived download grant | verified requester, one-time/short expiry |

External unauthenticated deletion intake should be a separate narrowly scoped route or web flow. It must not accept a caller-supplied canonical account ID as proof of ownership.

### 10.2 Staff-only routes

Staff routes should live behind a separate authentication and authorisation boundary, preferably a dedicated admin origin and network policy. Candidate actions include case assignment, escalation, verification review, approval, retention exception, export release and deletion execution.

Never expose a generic endpoint such as \`POST /admin/delete-account\` that accepts an arbitrary account ID and executes immediately. Use a request object, approval state, policy checks, typed execution plan and auditable job.

### 10.3 Worker jobs

Proposed typed jobs:

- \`support.notification.dispatch\`
- \`privacy.export.generate\`
- \`privacy.deletion.plan\`
- \`privacy.deletion.execute_category\`
- \`privacy.provider.revoke\`
- \`privacy.processor.instruction\`
- \`privacy.backup.reconcile\`
- \`privacy.deletion.verify\`
- \`privacy.retention.expire\`

Each job requires an idempotency key, schema version, request ID, bounded attempt count, lease/visibility timeout, dead-letter/manual-review path and a redacted outcome. Do not put access tokens or full personal data in queue messages; workers should retrieve the minimum required data from authorised stores.

## 11. Acceptance and verification matrix

Before any production rollout, add automated tests for at least the following:

| Area | Required test |
|---|---|
| Account binding | A caller cannot create/read another account's case by changing an ID |
| Enumeration | Existing and non-existing account recovery requests have equivalent public response shape |
| Recovery challenge | Expired, replayed, wrong-action and wrong-account challenges fail closed |
| Recovery race | Concurrent challenge consumption succeeds at most once |
| Session revocation | Revoke-all invalidates every active session and is atomic under concurrent rotation |
| Provider linking | Recovery cannot silently replace the last trusted provider without required proof |
| Support attachments | Oversized, spoofed MIME, malformed and malicious files are rejected/quarantined |
| Staff access | Unassigned cases and restricted privacy records are denied without explicit capability |
| Separation of duties | One operator cannot approve and execute a high-risk exception alone |
| Export | Export includes only the verified subject's in-scope data and excludes secrets/other players |
| Export delivery | Expired/replayed download grants fail and exported object expires as configured |
| Deletion | Duplicate request and retry do not duplicate or reverse operations |
| Deletion scope | Every inventoried data store has a tested delete/anonymise/retain action |
| Foreign keys | Deletion plan respects all RESTRICT constraints and dependent records |
| Provider failure | Provider outage leaves a truthful pending/reconciliation state |
| Backup restore | A restored backup re-applies completed deletion markers before serving traffic |
| Legal hold | Only approved scoped records are retained; unrelated data is still deleted |
| Audit | Every privileged read/action is attributable and logs contain no secrets |
| Notification | Delivery failure does not alter authoritative request state |
| Abuse controls | Rate limits and worker quotas prevent one account from exhausting the queue |
| Accessibility | External deletion path works without reinstalling or signing into the game |

No test in this matrix is claimed to have been run as part of this research.

## 12. Rollout gates and unresolved decisions

### Gate A — pre-release truthfulness

- Keep public pages explicit that support is email-based and pre-release.
- Keep the account-deletion page described as request preparation unless a real workflow is implemented.
- Maintain a manual mailbox process, access controls and the currently published retention procedure.
- Do not claim a response-time SLA, automatic deletion or in-game support portal.

### Gate B — before first account-creating mobile release

- Verify the exact current Apple App Store and Google Play account-deletion rules against the actual app design and current store-console forms.
- Provide an easily discoverable in-app deletion initiation route and a functioning external web route.
- Ensure the external path works for a player who has uninstalled the app.
- Implement actual identity verification, durable request tracking, execution, backup reconciliation and completion messaging.
- Complete data inventory, processor list, retention register, privacy notice and store Data Safety disclosures.
- Verify platform token revocation/unlink requirements for each provider actually integrated.

### Gate C — before broad support operations

- Deploy staff MFA, role separation, audit review and incident response.
- Test export and deletion end-to-end against production-like data stores and provider sandboxes.
- Establish support staffing, queue ownership, escalation and service-level objectives only when operational capacity is known.
- Conduct an external security review of recovery, staff access and deletion workflows.

### Open decisions (not selected here)

- Whether to use a self-hosted case module or an external helpdesk processor.
- Whether public support intake should remain email-first after launch.
- Which recovery factors PSZ will issue and support.
- Whether player-facing case status will be authenticated only or also use a secure external one-time reference.
- Exact response and completion targets by request type and jurisdiction.
- Exact export schema and attachment policy.
- Data retention periods for future tickets, recovery evidence, export artifacts, deletion audit and backups.
- Exact deletion strategy for the canonical account row versus minimal tombstone.
- Provider-specific unlink/revocation support and failure policy after final platform selection.
- Legal hold categories, approval roles and market-specific legal requirements.

## 13. Findings and recommendations

1. The existing public support and deletion pages are appropriately labelled as pre-release/email-based, but they must not be mistaken for a functioning ticket or deletion backend.
2. The current backend has a useful foundation—canonical PSZ accounts, Steam authentication, opaque sessions, session rotation/revocation, account-link challenges and shared rate-limit components—but does not yet provide account-wide recovery or deletion capabilities.
3. The current schema's restrictive foreign keys make a coordinated, explicitly inventoried deletion workflow necessary. A one-line account-row delete is neither technically sufficient nor a safe design.
4. Build the privacy request/deletion lifecycle as a durable workflow with separate verification, approval, execution, provider reconciliation, backup reconciliation and completion states.
5. Treat account recovery as a security-critical operation. Do not use public profile facts or email possession alone as proof for account transfer or destructive actions.
6. Do not add a third-party helpdesk until its data processing, access model, retention, export and deletion behavior have been reviewed.
7. Update the Privacy Policy and store disclosures only after the real architecture, processors and retention rules are known. Keep all published claims aligned with actual behavior.

## 14. Implementation boundary

This research change is documentation only. It must not:

- add or alter runtime source files;
- add migrations or API routes;
- change the current support, privacy or account-deletion websites;
- create staff accounts, credentials, support mailbox rules or provider configuration;
- claim Apple/Google/Steam/EOS account deletion or revocation is implemented;
- claim a privacy request, export or deletion workflow is available;
- change UE 5.8 or imply that a UE client/server build was tested.

## 15. Sources

Official platform and standards references consulted:

1. Apple, App Review Guidelines, section 5.1.1(v), Account Sign-In and account deletion: https://developer.apple.com/app-store/review/guidelines/
2. Apple, guideline reference 5.1.1(v), Offering account deletion in your app: https://developer.apple.com/go/?id=ar-ad-support
3. Apple, Human Interface Guidelines — Managing accounts: https://developer.apple.com/design/human-interface-guidelines/managing-accounts
4. Google Play, Understanding app account deletion requirements: https://support.google.com/googleplay/android-developer/answer/13327111
5. Google Play, User Data policy / Account Deletion Requirement: https://support.google.com/googleplay/android-developer/answer/10144311
6. Regulation (EU) 2016/679 (GDPR), especially Articles 5, 12, 15–17 and 20: https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng/
7. NIST SP 800-63B-4, Digital Identity Guidelines — Authentication and Authenticator Management, account recovery and compromised authenticators: https://pages.nist.gov/800-63-4/sp800-63b.html
8. OWASP Cheat Sheet Series, Forgot Password Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html

### Source interpretation notes

- Store rules are release gates, not a guarantee that a particular PSZ implementation will pass review. Re-check the live policy and app-specific requirements before submission.
- GDPR applies only where its territorial/material scope and conditions are met; this document does not provide a legal opinion or determine PSZ's controller status for every processing activity.
- NIST and OWASP are security design references. Following selected recommendations does not establish certification or compliance.
- Provider-specific account deletion must be validated against the exact provider products and contracts PSZ eventually uses. No provider integration is claimed as live or tested.

---

**Verification label:** source-inspected / research-only. No support, recovery, privacy-request, export or deletion feature was implemented or tested by this document.
