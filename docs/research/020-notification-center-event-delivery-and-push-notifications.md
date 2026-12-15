# Research 020 — Notification Center, Event Delivery and Push Notifications

**Status:** Research/design only  
**Repository:** `kira2000a00-art/Plague-Strike-Server`  
**Branch:** `research/steamworks-backend-scope-audit`  
**Engine constraint:** Unreal Engine 5.8 remains fixed  
**Platforms in scope:** Windows PC, Android and iOS  
**Canonical authority:** PSZ backend and the domain service that owns each event  
**Provider policy:** FCM/APNs are delivery adapters to evaluate; no provider or vendor is selected

---

## 1. Purpose and scope

This document defines a provider-neutral notification and event-delivery architecture for Plague-Strike Zombie (PSZ). It covers:

- durable in-game notification inbox;
- event creation and delivery between backend services and authenticated clients;
- transient real-time signals for active clients;
- optional operating-system push notifications on Android and iOS;
- device registration lifecycle and notification preferences;
- retry, deduplication, ordering, expiry, privacy and abuse controls;
- separation between gameplay-critical protocol messages and user-facing notifications.

This is not a chat or voice design. It does not create a player messaging system, public feed, social timeline, email campaign platform or marketing automation system.

Existing research boundaries:

- Research 015 owns matchmaking tickets, ready checks, party-atomic queueing and match formation.
- Research 016 owns authentication sessions, presence, reconnect and match participation.
- Research 017 owns match records, statistics and competitive records.
- Research 018 owns XP, levels, rewards and cosmetic entitlements.
- Research 019 owns friends, blocks, recently-met players and party/session invitations.
- Research 023 owns reports, moderation, sanctions and appeals.
- Research 024 owns account security, provider linking and recovery.
- Research 025 owns privacy, personal data and deletion lifecycle.
- Research 013 owns monitoring, incident response and disaster recovery.
- Research 014 owns infrastructure cost controls.

This document defines how a domain event may produce a notification. It does not transfer ownership of the underlying domain decision to a generic notification service.

## 2. Executive recommendation

Adopt a **durable PSZ notification inbox backed by PostgreSQL**, with an outbox-based dispatch pipeline. Treat external push and real-time delivery as best-effort projections of canonical backend state.

Recommended conceptual flow:

1. A domain service commits its business state change and a corresponding outbox event in the same database transaction.
2. An event dispatcher claims committed outbox rows and routes eligible events to notification handlers.
3. The notification handler applies user preferences, privacy, block, expiry and deduplication rules.
4. If the event warrants a durable inbox item, it writes that item idempotently.
5. If the event warrants an OS push, it creates a provider delivery task for registered eligible devices.
6. If a client is active, an optional realtime channel may send a small wake-up/invalidation hint.
7. The client fetches canonical notification state over the authenticated PSZ API and acknowledges read state.
8. Retries, duplicate delivery, provider outages and device-token changes are handled without duplicating the underlying business action.

**Critical invariant:** A push notification, realtime packet, deep link or client callback is never proof that an invitation, reward, sanction, match result or account action is valid. The client must fetch and revalidate current state from the owning PSZ service.

The transactional outbox pattern is recommended because committing database state and publishing an event as separate writes can leave the two systems inconsistent. AWS Prescriptive Guidance describes this dual-write problem and calls out duplicate messages, ordering and idempotent consumers as design concerns.

## 3. Verified repository baseline

The current `main` source tree and API router were inspected.

Observed facts:

- The HTTP application router exposes health/readiness, Steam authentication, session and account-link route families.
- The router is based on the Fetch API `Request`/`Response` model and currently allows GET and POST in its CORS preflight policy.
- The package is a private Node.js/TypeScript backend using PostgreSQL (`pg`), TypeScript and test tooling. The package dependencies inspected do not include a push provider SDK, message broker or realtime gateway.
- Existing migrations cover admission, allocation, service request nonces, dedicated-server registry, account identities, account linking and sessions.
- The inspected source tree contains no notification inbox, notification preference, push-device registration, event outbox, event consumer, WebSocket handler or SSE endpoint.
- Existing server registry and session features are not a general event delivery system.

This is a bounded inspection of the current repository tree and files, not a claim about external hosting or services outside this repository.

No notification feature, migration, route or provider configuration was added by this research document.

## 4. Three delivery classes — keep them separate

| Class | Purpose | Durability | Example |
|---|---|---|---|
| Durable inbox notification | User can see it later | Persisted in PSZ | Friend request, reward granted, security alert |
| Realtime client signal | Update an active screen quickly | Usually transient; canonical state is fetched | Party roster changed, invitation state changed |
| OS push notification | Alert user when app is backgrounded or closed | Provider/OS best effort; not the source of truth | Friend invite, selected social alert |

A single domain event may produce more than one class, but the policy must be explicit.

Examples:

- A friend request may create an inbox item and optionally send push.
- A party invitation may create a durable, expiring inbox item, send a push if permitted, and send a realtime hint to an active recipient.
- A match-ready signal is time-sensitive and belongs to the matchmaking protocol. It must not depend on a delayed push or an inbox notification.
- A weapon firing, hit, damage, movement or infection-state packet is gameplay/network protocol data, not a user notification.
- A security-critical account event may create an inbox item and a carefully worded push, but must not include secrets or recovery codes.

## 5. Authority and event ownership

The service that owns the business state is the only authority allowed to emit the corresponding trusted event.

Examples:

| Event | Owning authority | Notification handler may |
|---|---|---|
| Friend request created | Social service / Research 019 | Create recipient inbox item and optional push |
| Party invitation revoked | Party service / Research 015, 019 | Mark notification obsolete and optionally update active UI |
| Match result accepted | Result/progression service / Research 017 | Notify about finalized result |
| XP/reward granted | Progression service / Research 018 | Notify about committed reward |
| Account provider linked | Account security service / Research 024 | Create security notification |
| Global sanction applied/changed | Moderation service / Research 023 | Deliver a scoped notice under approved policy |
| Maintenance/outage announcement | Authorized operations/admin service | Deliver a versioned service notice |

The notification system must not independently decide that a player earned XP, was banned, joined a party, accepted an invitation or completed a match.

Do not publish a trusted event from client-supplied claims. The backend must derive the actor, recipient and state transition from authenticated identity and the owning domain service.

## 6. Event envelope

Use a versioned, typed event envelope. Conceptual example only:

```json
{
  "event_id": "opaque-unique-id",
  "event_type": "social.friend_request.created",
  "schema_version": 1,
  "occurred_at": "server-generated timestamp",
  "producer": "social-service",
  "aggregate_type": "account",
  "aggregate_id": "canonical-account-id",
  "aggregate_sequence": 42,
  "recipient_account_id": "canonical-account-id",
  "expires_at": "optional server timestamp",
  "correlation_id": "opaque-request-or-workflow-id",
  "payload": {
    "actor_account_id": "canonical-account-id"
  }
}
```

This envelope is illustrative and is not an implemented API contract.

Requirements:

- Generate event IDs on the trusted backend.
- Bind producer identity and event type to an allowlisted schema.
- Use schema versioning and explicit compatibility rules.
- Keep payloads minimal; do not include access tokens, provider tokens, session cookies, admission grants, server secrets, IP addresses or unnecessary personal data.
- Use canonical PSZ account IDs internally; never trust a display name or raw platform identifier as authorization.
- Use server timestamps, not client clocks, for expiry and ordering decisions.
- Aggregate sequence is useful for detecting stale/out-of-order projections, but consumers must not assume global ordering across unrelated aggregates.
- Validate payload size, field lengths, enums and recipient eligibility before processing.
- Do not expose internal event envelopes directly to clients.

## 7. Transactional outbox and delivery pipeline

### 7.1 Atomic business state + event intent

When a domain state transition requires downstream notification, write the state change and outbox event in the same database transaction.

Do not:
1. commit a friend request;
2. attempt to send a push;
3. assume that a successful/failed push controls whether the friend request exists.

The business transaction should succeed or fail independently of provider availability. The outbox row is committed with the business state; a worker dispatches it after commit.

AWS's transactional outbox guidance specifically describes the failure modes of writing to a database and a message system independently. It also warns that consumers should tolerate duplicate messages and that event order may matter.

### 7.2 Worker claim and retry

Recommended worker behavior:

- Claim a bounded batch of eligible outbox rows using a concurrency-safe database claim strategy.
- Use a lease/claim expiry so a crashed worker does not permanently own an event.
- Mark attempts with bounded retry count and next-attempt time.
- Use exponential backoff with jitter for transient provider/network errors.
- Distinguish permanent payload/configuration errors from retryable transport/provider failures.
- Move exhausted events into a reviewable dead-letter state; never silently discard important account/security events.
- Preserve event ID and idempotency key across every retry.
- Keep provider send latency outside the original domain transaction.
- Ensure a slow provider cannot block account, match or gameplay-critical request paths.

A queue/broker is not automatically required for the first implementation. PostgreSQL outbox polling is a plausible initial design for this repository's current PostgreSQL-backed scale, but worker throughput, lock contention and backlog must be measured before a production decision. A broker may be added later behind the same event contract if measurements justify it.

### 7.3 At-least-once dispatch, idempotent effects

Assume an outbox event can be delivered more than once. A worker may send a provider request successfully and crash before recording success. The next worker cannot safely infer that no send occurred.

Therefore:

- Inbox insertion must be idempotent on a stable event/recipient key.
- Provider delivery attempts must have a stable internal delivery ID.
- Client read/ack operations must be idempotent.
- Domain actions must be independently idempotent at their owning service.
- Do not promise exactly-once delivery to a physical device. External push services and operating systems control the final delivery and presentation.

### 7.4 Ordering

Only enforce ordering where the product requires it.

- Use aggregate sequence numbers for state changes concerning one account, party or invitation.
- Ignore or supersede stale projection events when a newer authoritative state exists.
- Do not let an old push resurrect an expired invitation or revoked relationship.
- Do not assume APNs or every push provider presents messages in the same order they were sent.
- A client must fetch the current invitation/party state before showing an actionable accept/join control.

Apple documents APNs as best-effort delivery and notes that it may throttle, delay or not deliver notifications in some circumstances. This confirms why push cannot be used as the durable event log or gameplay control channel.

## 8. Durable notification inbox

The inbox is the PSZ-owned record of user-facing notifications.

Suggested fields (conceptual):

| Field | Purpose |
|---|---|
| notification_id | Stable opaque notification identifier |
| recipient_account_id | Canonical PSZ recipient |
| source_event_id | Event that produced the notification |
| category | Allowlisted category |
| template_key | Localizable client presentation key |
| safe_parameters | Small, schema-validated display parameters |
| created_at | Backend creation timestamp |
| expires_at | Optional expiry |
| read_at | Nullable read timestamp |
| dismissed_at | Nullable dismissal timestamp |
| action_reference | Opaque reference to fetch authoritative state |
| schema_version | Client compatibility version |

Design constraints:

- Persist only notifications that the player may reasonably need to inspect later.
- Keep the inbox paginated and bounded.
- Support unread count without requiring a full inbox scan.
- Use stable cursor pagination (for example, created timestamp plus ID) rather than offset pagination for a changing feed.
- Read and dismiss operations must be recipient-scoped and idempotent.
- Expired notifications may remain in a short-lived audit/cleanup state, but their action must no longer be available.
- Do not store full rendered localized text as the canonical content. Store a template key and safe parameters so the client can localize consistently.
- The backend must validate template key/category and parameter types; the client must not interpret arbitrary HTML or executable content.
- Do not place sensitive account or moderation evidence in a push or notification preview.

The inbox is not a chat transcript, public activity feed or authoritative event store.

## 9. Event catalogue and notification policy

Create a centrally reviewed event catalogue before implementation. Each event type should define:

- owning service;
- allowed producer identity;
- recipient resolution rule;
- whether an inbox item is created;
- whether push is allowed;
- whether realtime hint is useful;
- expiry and deduplication policy;
- privacy classification;
- localization template;
- required authorization when the user opens the notification.

Illustrative policy matrix (not an approved launch list):

| Event | Inbox | Push | Realtime | Notes |
|---|---:|---:|---:|---|
| Friend request | Yes | Optional | Yes | Respect blocks and social preferences |
| Party invite | Yes, expires | Optional | Yes | Acceptance always revalidates party |
| Party invite revoked | Update/supersede | Usually no | Yes | Do not revive old invitation |
| Match ready | No | No | Match protocol | Time-critical; separate from notification pipeline |
| Match result finalized | Optional | Optional | Yes | Only after result acceptance |
| XP/reward committed | Optional | Optional | Yes | Read canonical progression state |
| Account provider linked | Yes | Optional security alert | Yes | Never include credentials |
| Password/session security event | Yes | Policy-dependent | Yes | Depends on actual account-security features |
| Sanction decision | Policy-defined | Policy-defined | Yes | Research 023 owns content, scope and appeal |
| Patch notes/maintenance | Optional | Opt-in | Yes | Versioned, authorized announcement |
| Weapon hit/damage/movement | No | No | Gameplay protocol | Not a notification |

Do not notify players for every low-level event. Excessive alerts create notification fatigue and can expose sensitive activity.

## 10. Realtime delivery to active clients

Realtime delivery is an optimization for an active client, not the durable record.

Potential transports:

- short polling over authenticated HTTP;
- Server-Sent Events (SSE);
- WebSocket;
- a provider-specific online subsystem mechanism.

No transport is selected here.

A sensible prototype should compare the simplest authenticated HTTP pull/polling design against a persistent realtime connection under expected mobile backgrounding, network switching, reconnect and server cost. WebSocket/SSE must not be added merely because the system is described as event-driven.

If a realtime channel is later selected:

- Authenticate the connection and bind it to one canonical account/session.
- Revoke or close it when the underlying session is revoked or expires.
- Revalidate account authorization for every subscription and command.
- Do not accept client-supplied recipient IDs as authority.
- Bound connection count, message size, subscriptions and send rate.
- Treat reconnect as a new authenticated connection; do not trust an old connection token indefinitely.
- Use sequence/cursor hints and fetch canonical state after reconnect.
- Do not send gameplay RPCs or Dedicated Server replication through the notification channel.
- Avoid sending private friend/presence data to a client that has lost authorization.
- Keep realtime channel failure independent from the domain transaction.

The existing backend CORS router currently permits only GET and POST in its preflight policy. Any future WebSocket/SSE/polling design requires an explicit transport/security review; do not assume it can be enabled by adding a route alone.

## 11. Android and iOS push adapters

### 11.1 Android — Firebase Cloud Messaging

Firebase documents the FCM HTTP v1 API for sending notification payloads, data payloads or both, addressed to a device registration identifier, topic or other supported target. Server authorization uses credentials such as Application Default Credentials or a service-account-derived OAuth 2.0 access token.

PSZ requirements:

- Keep FCM server credentials only in trusted backend secret storage.
- Never embed service-account private keys or server credentials in the game client.
- Register a device/install endpoint only after an authenticated PSZ account session is established.
- Bind each registration to canonical account, platform, app/environment and install metadata.
- Treat FCM registration identifiers as opaque secrets.
- Support registration refresh/replacement and explicit logout/account-switch cleanup.
- Remove registrations when FCM confirms they are unregistered/invalid; do not delete a valid registration merely because a payload is malformed.
- Apply send quotas, retry/backoff and payload-size validation.
- Do not use broad topics for private account events or invitations.

Firebase's current token-management guidance describes a transition toward Firebase Installation IDs (FIDs) and recommends storing registration freshness and removing stale/invalid registrations. The exact SDK and identifier strategy must be checked against the selected Android client integration before implementation.

### 11.2 iOS — Apple Push Notification service

Apple documents a provider-server → APNs → device → app delivery path. The app registers and provides a device token; the provider server constructs and sends a notification request to APNs over HTTP/2 and TLS.

PSZ requirements:

- Keep APNs signing keys/certificates only in trusted backend secret storage.
- Never embed APNs provider credentials in the app.
- Bind device registration to the authenticated canonical PSZ account and app environment.
- Distinguish sandbox/development from production environment.
- Support token rotation and account switching.
- Process APNs response status and remove invalid device registrations only when the response justifies it.
- Respect user permission, notification settings and platform presentation behavior.
- Use minimal payloads and fetch authoritative content from PSZ after opening.
- Do not assume that successful APNs submission means the user saw or opened the notification.

Apple states that APNs may delay, throttle or fail to deliver notifications and that notification ordering is not a reliable application-level guarantee. The inbox remains canonical.

### 11.3 FCM on Apple platforms vs direct APNs

Firebase also provides an FCM SDK path for Apple platforms and relies on APNs for delivery. This creates an architectural choice:

- direct APNs provider adapter; or
- FCM as a common cross-platform provider abstraction with APNs configuration behind it.

No choice is made here. Compare operational complexity, token lifecycle, analytics/diagnostics, credentials, failure visibility, vendor dependency and data handling. Do not register the same installation through multiple competing pipelines unless deduplication and ownership semantics are explicit.

## 12. Windows PC / Steam client delivery

Do not assume Windows PC has the same OS push channel as Android/iOS.

For the first PC client design, the safe baseline is:

- fetch inbox after authenticated sign-in and when the notification screen opens;
- refresh unread state while the game is active using the chosen authenticated client update mechanism;
- display in-game UI for eligible events;
- optionally evaluate Steam Overlay integration for invitation convenience, but do not equate Overlay callbacks with a trusted PSZ notification or accepted party state.

Steam friend/party invitation semantics remain under Research 019. Steamworks identity and Overlay are not a general PSZ durable inbox.

No Windows desktop push provider or Steam notification transport is selected.

## 13. Notification preferences and quiet behavior

Preferences should be explicit and category-based.

Potential controls (not selected):

- enable/disable OS push globally;
- per-category push preference;
- in-game notification preference;
- sound/vibration presentation preference;
- quiet hours or temporary mute;
- privacy-sensitive preview setting.

Requirements:

- Essential account/security notices may have a separate policy from optional social/game notices, but the exact mandatory categories require product and legal review.
- A disabled push preference must not delete the durable inbox item.
- OS-level permission denial must not disable in-game inbox.
- Respect platform-level notification permission and app notification settings.
- Quiet hours should be evaluated using a documented timezone policy; do not trust a client-provided timezone as a security boundary.
- Do not use push opt-in as a condition for gameplay access.
- Do not send marketing/re-engagement campaigns through this transactional system without a separate product, consent and compliance review.

## 14. Device registration and account lifecycle

A device registration is a delivery endpoint, not a player identity.

Conceptual record fields:

- endpoint ID;
- canonical account ID;
- platform and provider;
- provider installation/token identifier (encrypted at rest or stored using a reviewed secret-protection design);
- app ID/bundle/package and environment;
- created/last-refreshed/last-success timestamps;
- active/revoked/invalid status;
- client build and notification capability flags where necessary.

Rules:

- One account may have multiple active devices.
- A device may change accounts; account switching must not leave the previous account's private notifications reachable.
- Re-registering the same installation must update idempotently rather than create unbounded duplicates.
- Logout may revoke the device's account binding according to the approved product policy; do not assume deleting the OS token is equivalent to logging out.
- Provider token refresh must replace the old token safely.
- Account deletion must revoke registrations and remove or anonymize notification data according to Research 025.
- Provider tokens and credentials must not appear in logs, crash reports or analytics.
- Device registration APIs must require authenticated session, CSRF protection where cookie-authenticated, strict origin rules, rate limits and bounded request bodies.

## 15. Security and abuse model

| Threat | Required control |
|---|---|
| Forged event | Only allowlisted trusted service producers can write outbox events |
| Cross-account notification read | Derive recipient from authenticated session; recipient-scoped query |
| Push token theft | Treat tokens as secrets; encrypt at rest, restrict access, redact logs |
| Account switch leakage | Rebind/revoke device endpoint and clear client-side private state |
| Duplicate worker send | Stable event/delivery IDs, idempotent inbox and consumer |
| Out-of-order event | Aggregate sequence, expiry, authoritative state fetch |
| Stale deep link | Opaque short-lived reference; server revalidates current state |
| Push spam | Per-account/category/device rate budgets and provider quotas |
| Provider credential compromise | Secret manager, rotation, least privilege and audit |
| Payload injection | Typed templates and strict parameter allowlist; no HTML/script |
| Enumeration | No public endpoint to query another account's notifications/devices |
| Realtime hijack | Authenticated connection, session binding, revocation and origin policy |
| Sensitive lock-screen disclosure | Minimal payload and configurable preview behavior |
| Replay | Idempotency keys, event expiry and single-use domain action tokens where needed |
| Worker poison event | Bounded retries, dead-letter state, alert and operator review |

A notification is not a credential. Never embed a reusable invitation secret, session token, password reset token or server admission grant in a push payload.

## 16. API surface proposal

Conceptual routes only; no route is implemented.

| Operation | Caller | Core validation |
|---|---|---|
| Register/update device endpoint | Authenticated client | Canonical account, provider/platform, bounded opaque token, rate limit |
| Revoke device endpoint | Authenticated client | Endpoint belongs to current account |
| List inbox | Authenticated client | Recipient-scoped cursor pagination |
| Get unread count | Authenticated client | Recipient-scoped aggregate |
| Mark notification read | Authenticated client | Recipient owns item; idempotent |
| Dismiss notification | Authenticated client | Recipient owns item; idempotent |
| Fetch action target | Authenticated client | Revalidate owning domain state and authorization |
| Update notification preferences | Authenticated client | Allowlisted categories and values |
| Internal event ingest | Trusted backend service | Service identity, event allowlist, schema validation, replay/idempotency |
| Provider delivery callback/feedback | Trusted provider adapter | Authenticated provider response, endpoint mapping |

Do not expose a public arbitrary-push endpoint. A client must never be able to request “send this text to account X”.

## 17. Localization and client rendering

Store semantic template keys and safe parameters, not pre-rendered English strings.

Example conceptual template:

- key: `social.friend_request_received`
- parameter: safe display label resolved through current profile privacy policy
- action reference: opaque ID used to fetch the current friend-request state

Requirements:

- Localize on the client using the game's approved localization catalogue.
- Use the same localization key catalogue across PC, Android and iOS.
- Define fallback behavior when a client is older than the notification schema.
- Unknown event types should render a generic safe notice or be omitted, not crash the UI.
- Right-to-left languages must be handled by the UI layout/localization system; the backend should not hardcode text direction.
- Never render arbitrary remote HTML, markup, rich text or executable action descriptions.
- The notification preview may be more restrictive than the in-game inbox for lock-screen privacy.

## 18. Reliability, expiry and user-visible guarantees

Define delivery states separately:

- `created`: durable notification item committed;
- `queued`: provider delivery requested;
- `accepted_by_provider`: provider accepted the send request;
- `failed_retryable`: transient failure;
- `failed_terminal`: permanent failure or invalid endpoint;
- `expired`: notification no longer actionable;
- `read`: user marked it read;
- `dismissed`: user removed it from active inbox view.

Do not label `accepted_by_provider` as delivered, displayed or read.

Guarantee boundaries:

- PSZ can guarantee that an inbox row was committed if the database transaction succeeded.
- PSZ can guarantee idempotent processing of its own event/inbox records if implemented and tested.
- PSZ cannot guarantee that an OS push was displayed, seen or opened.
- PSZ cannot guarantee immediate delivery while a device is offline, the app is force-quit, permissions are denied or a provider is unavailable.
- A delayed notification must not make an expired invitation or obsolete action valid again.

Use event-specific expiry. A party invitation should follow its owning party policy. A security notice may remain available longer. Exact retention and expiry values remain undecided.

## 19. Observability and cost controls

Monitor:

- outbox backlog count and oldest event age;
- event dispatch attempts, retry and dead-letter rates;
- inbox creation/read/dismiss rates;
- provider acceptance and error classes;
- invalid endpoint/token rate;
- delivery latency by provider/platform;
- realtime connection count and disconnect/reconnect rate if such transport is selected;
- duplicate suppression and stale-event rejection;
- notification volume per account/category;
- database query latency and index/retention growth.

Cost controls:

- Apply per-account, per-category and global send budgets.
- Collapse superseded state-change hints rather than sending every intermediate update.
- Avoid push for high-frequency gameplay or presence changes.
- Use bounded batches and provider-specific quotas.
- Apply retention/partitioning only after measuring volume and reviewing deletion/audit needs.
- Billing alerts are not a substitute for application-level send limits and abuse controls.

Do not choose a broker, push vendor or paid notification platform without measured volume, pricing and operational comparison.

## 20. Acceptance and failure-injection test matrix

| Area | Required test |
|---|---|
| Atomicity | Domain transaction rollback leaves no dispatchable outbox event |
| Outbox crash | Worker crash after claim is recovered after lease expiry |
| Duplicate | Reprocessing same event creates one inbox item |
| Send ambiguity | Provider accepted send but worker crashed before recording response |
| Ordering | Old invite update cannot overwrite newer revoked/accepted state |
| Expiry | Delayed push cannot revive expired action |
| Authorization | Account A cannot read/acknowledge account B's inbox item |
| Device binding | Account switch cannot expose previous account notifications |
| Token refresh | New provider token replaces old registration safely |
| Invalid token | Provider invalid-registration response disables only the affected endpoint |
| Provider outage | Domain action and durable inbox continue without push provider |
| Rate limits | Notification storm is bounded per account and globally |
| Privacy | Lock-screen payload contains no secret or unnecessary sensitive data |
| Localization | Unknown template/schema safely degrades on older clients |
| Realtime | Reconnect fetches canonical state and does not replay stale authority |
| Session revocation | Revoked session cannot keep a privileged realtime subscription |
| Deletion | Account deletion revokes endpoints and applies Research 025 retention policy |
| Observability | Provider acceptance is not counted as device display/read |
| Mobile lifecycle | Permission denied, app backgrounded, token changed, reinstall and account switch |
| PC lifecycle | Sign-in, reconnect and inbox pagination remain correct without OS push |
| Load | Backlog growth, batch contention and provider throttling are bounded |

## 21. Staged implementation gates

1. **Product event catalogue:** approve launch notification categories and define which are durable, realtime-only or push-eligible.
2. **Policy:** decide preferences, quiet hours, previews, expiry, retention and account-security notification requirements.
3. **Backend transaction audit:** identify which domain writes can safely emit outbox rows in the same transaction; avoid a generic event hook that bypasses domain ownership.
4. **Durable inbox prototype:** implement PostgreSQL inbox/outbox with idempotency, cursor pagination, read/dismiss state and failure tests.
5. **Worker prototype:** add lease-based dispatch, bounded retries, dead-letter handling, metrics and provider-independent test adapter.
6. **PC client integration:** implement authenticated inbox retrieval and localization; do not wait for push infrastructure.
7. **Mobile endpoint prototype:** verify current Android FCM/FID lifecycle and iOS APNs/FCM token lifecycle using test applications and protected credentials.
8. **Provider decision:** compare direct APNs + FCM with a unified provider option; evaluate costs, credentials, data residency, diagnostics, failure behavior and operational burden.
9. **Realtime decision:** measure authenticated polling against SSE/WebSocket only if active-client latency requires it.
10. **Security/privacy review:** test cross-account access, device reassignment, token leakage, deletion, spam and lock-screen exposure.
11. **Staged rollout:** feature flags, per-platform opt-in, volume caps, dashboards and rollback.

## 22. Decisions intentionally left open

- Whether durable inbox ships in the first public release or after launch.
- Initial event categories and which are push-eligible.
- Direct APNs versus FCM on iOS.
- Whether FCM is selected for Android.
- Whether any provider aggregation service is justified.
- Device identifier model and retention.
- Push preference defaults and security-notice exceptions.
- Quiet-hour and timezone policy.
- Inbox retention, expiry and unread badge policy.
- Polling interval or persistent realtime transport.
- Whether an internal message broker is needed beyond PostgreSQL outbox.
- Provider region/data-processing requirements and credentials storage.
- Whether desktop/Steam-specific notification integration is useful.
- Exact quotas, retry ceilings, backlog alerts and cost limits.

No option above is silently treated as selected or implemented.

## 23. Implementation status and evidence labels

**Verified from current repository source:** HTTP API routing for authentication, sessions and account links; PostgreSQL-backed account/session/admission components; no notification inbox, event outbox, push endpoint registry, notification preference, WebSocket or SSE implementation in the inspected source tree.

**Verified from official documentation:**
- AWS describes the transactional outbox pattern, the database/message dual-write failure and duplicate/idempotency/order considerations.
- Firebase documents FCM HTTP v1 server sends, server-side credentials, registration management, FID transition and invalid endpoint handling.
- Apple documents the provider-server/APNs/device delivery architecture, HTTP/2 + TLS provider connection and best-effort delivery constraints.

**Not implemented or tested:** no schema, migration, route, event dispatcher, inbox service, provider adapter, device registration, push credential, notification UI, realtime channel, FCM/APNs test or production delivery was created or tested.

## 24. Official references

1. AWS Prescriptive Guidance, Transactional outbox pattern: https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html
2. Firebase, Send a message using FCM HTTP v1 API: https://firebase.google.com/docs/cloud-messaging/send/v1-api
3. Firebase, Best practices for FCM registration management: https://firebase.google.com/docs/cloud-messaging/manage-tokens
4. Firebase, FCM error codes: https://firebase.google.com/docs/cloud-messaging/error-codes
5. Firebase, Migrate from registration tokens to Firebase Installation IDs: https://firebase.google.com/docs/cloud-messaging/migrate/tokens-to-fids
6. Apple, Setting up a remote notification server: https://developer.apple.com/documentation/usernotifications/setting-up-a-remote-notification-server
7. Apple, Establishing a connection to APNs: https://developer.apple.com/documentation/usernotifications/establishing-a-connection-to-apns
8. Apple, Sending notification requests to APNs: https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns
9. Apple, Handling notification responses from APNs: https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns

---

**End of Research 020.**
