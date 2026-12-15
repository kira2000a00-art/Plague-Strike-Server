# Research 015 — Matchmaking Fairness, Queue Policy and Match Formation

**Status:** Research/design only  
**Engine constraint:** Unreal Engine 5.8 remains fixed.  
**Product topology:** PC/Android/iOS clients; official matches on server-authoritative Dedicated Servers; no player-hosted or P2P fallback.  
**Scope:** Official matchmaking tickets, parties, queue lifecycle, match composition, latency, skill fairness, team assignment, acceptance, reconnect and backfill.

## 1. Purpose and non-goals

This document defines a provider-neutral matchmaking policy for Plague-Strike Zombie (PSZ). It is intended to prevent a future implementation from treating matchmaking as a simple “find any open server” operation.

It does not select a matchmaking vendor, define a final rating algorithm, set ping/skill thresholds, promise queue times, or claim any matchmaking feature exists. The current repository audit and prior research do not establish measured population, regional concurrency, match duration, player-skill distribution or UE 5.8 server behavior. Those inputs must be measured before numeric rules are frozen.

The matchmaker chooses a fair and feasible roster. It does not simulate gameplay, decide authoritative combat outcomes, or replace the Dedicated Server's admission checks.

## 2. Product constraints and match profiles

PSZ must keep distinct queues for materially different rulesets. A ticket must identify a server-approved match profile, not arbitrary client-supplied game rules.

Initial profile candidates to validate:

- **Mutation Wars 5v5:** two opposing teams, with the selected mode's human/infected faction rules and objective configuration. Team assignment must respect the mode's actual roster rules.
- **Biohazard / Infection:** use the exact player-count, infection-start and role rules approved for that playlist. Do not assume a conventional symmetric 5v5 composition.
- **Training / practice:** separate from ranked or public competitive queues; it must not consume official competitive slots unless explicitly designed to do so.
- **Future ranked 1v1 / 5v5:** separate profiles and rating populations; do not mix ranked and casual tickets by silently weakening competitive constraints.

These are profile candidates, not a declaration that all modes or ranked play are implemented or launch-approved.

Each profile should version its rules. A queued ticket references a profile/ruleset version so a live configuration change cannot silently reinterpret an existing request.

## 3. Responsibility boundaries

Recommended flow:

1. Client requests queue entry for a named profile and party.
2. Backend authenticates each account and checks sanctions, eligibility, playlist availability and party membership.
3. Backend creates one durable ticket for the whole party and records its idempotency key.
4. Matchmaker searches compatible tickets and proposes a complete roster and team assignment.
5. Matchmaking coordinator atomically reserves every player and ticket for exactly one proposal.
6. Hosting allocator requests a suitable official Dedicated Server only after a valid roster is formed (or according to a measured capacity strategy).
7. Backend binds match ID, allocation ID, server build/protocol and roster into a signed or otherwise authenticated admission grant.
8. Server independently validates each connecting player's match-bound admission and current state.
9. Match becomes active only after server readiness and the required player admission policy are satisfied.

Steamworks, EOS and Unreal Online Services may provide identity, session or transport-related capabilities, but they are not automatically the PSZ policy authority or hosting allocator. This separation is consistent with the earlier architecture audit.

## 4. Ticket and party invariants

A ticket should contain only server-validated fields:

- ticket ID and idempotency key;
- canonical PSZ account IDs for all party members;
- party ID and party revision;
- playlist/profile ID and ruleset version;
- queue-entered timestamp and current lifecycle state;
- server-derived skill/rating data, if that playlist uses it;
- latency measurements with timestamp, measurement method and candidate region;
- platform/cross-play eligibility flags derived from verified account/platform state;
- optional accessibility or input-pool preference only where product policy explicitly supports it;
- cancellation and expiry metadata.

Never trust a client-supplied skill rating, sanction state, account ownership, party membership, server region or measured ping as authoritative.

**Party atomicity:** a party is a single matchmaking ticket. Do not split a party to complete a match unless the product explicitly adds an opt-in split policy. The default should be no silent party splitting.

Before ticket creation, validate that every member is eligible, not already in another active queue ticket, not in an incompatible match state, and allowed to join the requested profile. Revalidate critical eligibility at match commitment and server admission.

## 5. Queue lifecycle and concurrency safety

Recommended state machine:

`CREATED → QUEUED → SEARCHING → PROPOSED → ALLOCATING → ASSIGNED → JOINING → ACTIVE → COMPLETED`

Terminal or recovery states should include `CANCELLED`, `EXPIRED`, `FAILED` and `RECOVERY_REQUIRED`.

Rules:

- State transitions are conditional and persisted; a delayed worker must not overwrite a newer state.
- One canonical account may hold at most one active official matchmaking ticket unless a deliberate product rule permits otherwise.
- A player may belong to at most one committed official match roster.
- Match proposal creation and player reservation must be atomic or use a recoverable compare-and-set/lease protocol.
- Ticket cancellation racing with match formation must have one deterministic winner. If cancellation wins before commitment, the player cannot be allocated. If commitment wins, cancellation must return the current committed state rather than pretend the player was removed.
- All externally retried operations require idempotency keys and bounded retry behavior.
- Expired tickets and abandoned allocations require reconciliation; never rely only on in-memory queue state.
- A provider timeout is not proof that allocation failed. Query/reconcile the provider resource before issuing another allocation.

Open Match documents the need to resolve overlapping proposals when concurrent match functions may select the same tickets. PSZ must enforce the same invariant regardless of provider: a ticket cannot be committed to two matches.

## 6. Match quality dimensions and hard/soft constraints

Separate hard eligibility rules from soft optimization goals.

**Hard constraints (never relaxed automatically):**

- correct playlist and ruleset version;
- valid account and sanction eligibility;
- party integrity and maximum party size;
- required team/roster sizes and mode-specific role constraints;
- platform/build/protocol compatibility;
- server admission and security requirements;
- no duplicate account or ticket in a roster;
- maximum safe latency limit, once measured and approved;
- regional/legal availability restrictions, if applicable.

**Soft objectives (may be traded off under an explicit expansion policy):**

- skill/rating distance;
- preferred latency below the hard ceiling;
- party-vs-party balance;
- queue age;
- input pool preference, if supported and disclosed;
- avoid repeated rematches or repeated teammate/opponent patterns, if population permits.

Do not combine all dimensions into one opaque weighted score without retaining the reason for the match decision. Store a compact decision explanation (rule version and evaluated bands), not unnecessary personal data.

## 7. Skill rating and fairness policy

Do not invent an MMR formula before the game has stable match outcomes and enough trustworthy data.

Recommended staged approach:

1. Launch casual matchmaking without pretending that an uncalibrated rating is a reliable skill measure.
2. Collect server-verified match outcomes and participation data with anti-abuse controls.
3. Evaluate candidate rating systems offline against historical/simulated data.
4. For ranked launch, define rating population by playlist/mode and season policy; keep different modes separate unless evidence supports a shared rating.
5. Evaluate rating uncertainty, new-player placement, inactive-player decay, party rating aggregation, smurf/boosting abuse and role asymmetry before choosing an algorithm.
6. Keep rating updates server/backend authoritative and idempotent per completed match.

For asymmetric infection modes, a single team-average rating may be misleading. Evaluate role-specific performance and faction win rates; do not punish players for a role assignment that the mode or matchmaker imposed. Any rating model must be tested for incentive effects and exploitability.

## 8. Team composition and party balancing

The matchmaker should build the roster first, then assign teams under the profile's rules. Where parties are allowed, preserve party cohesion and evaluate the resulting team balance.

For 5v5 Mutation Wars, a candidate policy is to compare possible team partitions using a mode-specific quality function that accounts for party blocks and validated skill estimates. The function must not split parties merely to improve a numeric score.

For infection modes, team/faction assignment must follow the mode's infection rules. If the first infected player is selected randomly or by a game rule, that decision belongs to the authoritative match/game logic, not a client-selected ticket attribute.

Do not expose hidden opponent skill values or detailed rating components to clients. Provide a comprehensible queue status without enabling targeted dodging or manipulation.

## 9. Latency and region selection

Measure latency from the client to candidate official server regions using a consistent, authenticated measurement protocol. Record measurement timestamp and reject stale or missing samples according to a defined policy.

Region selection should optimize the roster's experience, not simply use the party leader's ping. Candidate objectives include minimizing worst-player latency or minimizing a robust percentile/aggregate, subject to a hard per-player ceiling. The chosen objective must be explicit and benchmarked.

Do not set a universal ping threshold in this document. Establish it using real cross-platform network tests, representative ISP/mobile networks, packet loss and jitter distributions, and the actual UE 5.8 transport/provider path.

A region expansion policy may consider another region only if every player remains within the approved hard ceiling and the additional region is permitted for the match. Do not trade one player's unplayable latency for a better average.

## 10. Queue expansion and wait-time policy

Gradually relaxing soft constraints can reduce long waits, but expansions must be deterministic, visible in telemetry and versioned.

Recommended order for evaluation:

1. Expand the acceptable skill band within a pre-approved competitive ceiling.
2. Relax soft preferences such as preferred input pool only if the user-facing policy explicitly permits cross-pool play.
3. Consider additional regions only when each player's measured latency remains under the hard ceiling.
4. Never relax roster integrity, sanctions, platform compatibility, party atomicity, server admission, or hard latency limits.

Expansion timers should be measured from a clearly defined ticket timestamp. Avoid resetting a player's wait indefinitely whenever a new ticket joins a partial proposal. Prevent starvation by considering ticket age and bounded fairness between parties of different sizes.

AWS FlexMatch documents rule expansions as a way to broaden acceptable criteria over time; this is a reference pattern, not a requirement to adopt AWS or its exact behavior.

## 11. Match acceptance, dodging and ready checks

Player acceptance is a product decision, not a default assumption. Acceptance flows can reduce unwanted matches but create additional failure and queue-time complexity.

If PSZ uses a ready check:

- every party member must respond;
- acceptance is bound to the exact proposal/match ID and expires;
- duplicate or stale responses are idempotently rejected;
- a party with one non-responding member follows a published policy;
- players who accepted should not be unfairly penalized for another party member's failure;
- repeated deliberate declines may be rate-limited or handled by a transparent cooldown policy, but network failures and client crashes must not automatically be treated as malicious dodging;
- the system must not allow a player to inspect opponents and repeatedly decline until receiving a favorable match.

No penalty duration or acceptance timeout is selected here. Measure UX and failure rates first.

## 12. Allocation, assignment and server admission

A successful roster proposal is not yet a playable match.

The coordinator must:

- acquire a unique match commitment;
- reserve all accounts and tickets;
- allocate one compatible official Dedicated Server;
- bind the exact server build, protocol, region, playlist and ruleset;
- issue per-player match-bound admission credentials with short validity and replay protection;
- wait for authenticated server readiness;
- return connection details only to the assigned accounts;
- reconcile partial failure without duplicating a match or leaving players indefinitely reserved.

If allocation fails, preserve or release tickets according to a deterministic recovery policy and bounded retry budget. Do not silently switch to P2P, listen-server or a community server.

The server independently checks account-to-match membership, grant expiry, build/protocol compatibility, roster capacity and current match state. Backend matchmaking success is not a substitute for server authorization.

## 13. Reconnect, disconnect and backfill policy

Separate temporary network loss from voluntary leave, client crash, kick, sanction and match completion.

For a reconnect:

- retain the player's roster slot for a bounded, product-defined grace period;
- issue a fresh short-lived reconnect credential after account authentication;
- bind it to the same account, match, slot and server;
- reject stale grants and duplicate active connections;
- let the server determine whether the player is still eligible to resume.

Backfill is mode-dependent. It may be acceptable in casual modes before a defined match phase, but harmful or unfair in ranked/competitive rounds after meaningful progress. Define per-profile rules for whether backfill is allowed, when it stops, and how a replacement is assigned.

Never backfill into a role/faction that violates the mode's rules. The server must approve the final roster mutation and replicate it authoritatively. Keep at most one active backfill operation per match unless the chosen system proves safe concurrency.

AWS FlexMatch documentation distinguishes filling initially undersized sessions from replacing players who leave during a match; PSZ should make this distinction explicitly rather than treating all empty slots alike.

## 14. Observability and fairness metrics

Measure queue quality without collecting unnecessary personal data.

Core metrics:

- queue wait time: p50/p95/p99 by playlist, region, party size and platform cohort;
- time from proposal to allocation-ready and first successful player join;
- match completion and allocation failure rates;
- cancellation, timeout, acceptance decline and no-response rates;
- player latency distribution per match (p50/p95/max), packet loss and jitter where available;
- skill/rating spread and team-balance outcomes for rated modes;
- party split violations (target zero), duplicate-ticket/roster conflicts (target zero);
- reconnect success and backfill rate/outcome;
- queue starvation and age distribution;
- provider allocation errors and orphaned reservations.

Use bounded-cardinality metric labels. Keep account IDs, ticket IDs and match IDs in access-controlled event/log records, not metric labels. Define retention and access separately under the privacy policy.

## 15. Abuse cases and security tests

Test at least:

1. Same account submits concurrent queue requests from multiple devices.
2. Party membership changes during ticket creation or proposal.
3. Party leader disconnects or leaves the party while queued.
4. Duplicate/replayed create, cancel, accept, decline and reconnect requests.
5. Two concurrent match workers propose the same ticket.
6. Client forges skill, ping, region, party or platform attributes.
7. Stale latency samples or deliberately manipulated ping reports.
8. Ticket cancellation races with allocation commitment.
9. Provider timeout occurs after resource creation but before response delivery.
10. One party member declines or times out during acceptance.
11. Reconnect grant is replayed from another account/device/session.
12. Backfill races with match end, round transition or server drain.
13. Sanction is applied after queue entry but before server admission.
14. Queue flood attempts to exhaust ticket storage or allocation capacity.
15. Cross-play/input-pool policy changes while tickets are active.
16. Matchmaking ruleset is updated while old-version tickets remain queued.

Every test should record rule version, ticket/match/allocation IDs, event order, expected state transition and final cleanup result.

## 16. Provider and architecture decision

Do not choose a provider because its marketing page says it has matchmaking. Compare only after a PSZ-specific prototype proves:

- party ticket semantics and atomic roster assignment;
- required custom rules and deterministic expansion behavior;
- latency measurement and regional placement;
- acceptance/cancel/retry behavior;
- concurrency collision handling;
- manual control over server allocation and PSZ admission;
- backfill behavior by playlist;
- data export, operational visibility and cost;
- ability to retain PSZ-owned account, sanction and match authority.

AWS FlexMatch is a documented managed rules-based reference. Open Match is a framework that requires PSZ-owned Match Function/Director and integration with a game-server allocation system. Neither is selected. UE 5.8 exposes session/matchmaking interfaces, but the existence of an engine API does not prove that a provider-specific cloud matchmaker or PSZ's desired policy is implemented.

## 17. Decisions intentionally left open

- Which playlists ship at launch and their exact roster rules.
- Whether ranked matchmaking exists at launch.
- Skill algorithm, rating uncertainty and season reset policy.
- Party size limits and whether any mode permits party splitting.
- Ready-check/acceptance behavior and timeout.
- Ping ceiling, region set and latency objective.
- Queue expansion schedule and hard/soft rule classification per playlist.
- Reconnect grace period and slot reservation policy.
- Which casual modes permit backfill and at what match phase.
- Matchmaking provider versus PSZ-owned implementation.
- Required queue wait-time and match-quality SLOs.

These require product approval, population assumptions, measured UE 5.8 network data and provider prototype results.

## 18. Implementation sequence after the game server prototype exists

1. Freeze launch playlist definitions and versioned roster rules.
2. Define ticket, party and match state machines with database constraints and idempotency.
3. Implement one queue profile end-to-end with no skill expansion and conservative latency rules.
4. Prove atomic ticket reservation under concurrent workers and retries.
5. Integrate official server allocation and independent server admission.
6. Add telemetry for queue wait, latency, allocation and fairness.
7. Run synthetic population tests and cross-region/cross-platform network tests.
8. Add party balancing and skill-based matching only after trustworthy outcome data exists.
9. Prototype ready-check, reconnect and backfill separately per playlist.
10. Compare providers against the same acceptance and failure test suite before selection.

**Conclusion:** PSZ matchmaking should optimize fair, low-latency roster formation while preserving strict party, identity, security and Dedicated Server admission invariants. Hard safety and compatibility rules must never be relaxed to shorten queues. Numeric thresholds and provider selection remain unapproved until real workload and network measurements exist.

## Official references reviewed

- Amazon GameLift Servers — Design a FlexMatch rule set: https://docs.aws.amazon.com/gameliftservers/latest/flexmatchguide/match-design-ruleset.html
- Amazon GameLift Servers — Rule types, including latency and party aggregation: https://docs.aws.amazon.com/gameliftservers/latest/flexmatchguide/match-rules-reference-ruletype.html
- Amazon GameLift Servers — Rule expansions: https://docs.aws.amazon.com/gameliftservers/latest/flexmatchguide/match-rulesets-components-expansion.html
- Amazon GameLift Servers — Matchmaking ticket lifecycle/status: https://docs.aws.amazon.com/gameliftservers/latest/apireference/API_MatchmakingTicket.html
- Amazon GameLift Servers — Player acceptance: https://docs.aws.amazon.com/gameliftservers/latest/flexmatchguide/match-client-accept.html
- Amazon GameLift Servers — Backfill existing games: https://docs.aws.amazon.com/gameliftservers/latest/flexmatchguide/match-backfill.html
- Amazon GameLift Servers — Backfill request API: https://docs.aws.amazon.com/gameliftservers/latest/apireference/API_StartMatchBackfill.html
- Open Match — Matchmaker architecture and ticket/assignment flow: https://open-match.dev/site/docs/guides/matchmaker/
- Open Match — Evaluator and overlapping match proposals: https://open-match.dev/site/docs/guides/evaluator/
- Unreal Engine 5.8 — ISessions API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineServicesInterface/ISessions?application_version=5.8
- Unreal Engine 5.8 — StartMatchmaking API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/OnlineSubsystem/IOnlineSession/StartMatchmaking?application_version=5.8

**Evidence boundary:** provider documentation establishes available reference patterns, not PSZ compatibility or implementation. No matchmaking provider has been integrated; no UE 5.8 build, server, network test, rating algorithm, production queue or live match has been created or tested by this research.
