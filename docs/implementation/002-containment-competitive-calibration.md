# Containment Competitive calibration: ten completed matches

## Status

Product rule for the official Containment Competitive 5v5 mode. This document records the rule; it does not claim that MMR, calibration, or the full Competitive matchmaking system is implemented.

## Official mode identity

- Display name: **Containment**.
- Backend playlist ID: `containment`.
- Format: official Competitive 5v5, ten players, two teams of five.
- Containment is the game's official ranked mode, not a separate casual playlist.
- Community Server matches are outside the official Competitive rating domain and never affect Competitive MMR or calibration.

## Calibration rule

Both initial calibration and an explicitly activated voluntary recalibration require exactly **10 completed official Containment Competitive matches**.

The counter measures completed matches, not wins:

- 5 wins + 5 losses = 10 matches.
- 7 wins + 3 losses = 10 matches.
- 2 wins + 8 losses = 10 matches.
- 10 losses = 10 matches.

Every eligible completed match contributes one completion to each of its ten roster accounts, independent of that account's match outcome. The outcome still affects rating calculation; it does not determine whether the match counts toward the ten-match requirement.

## Eligible results

- `team_0_win`: counts for all ten roster accounts.
- `team_1_win`: counts for all ten roster accounts.
- `draw`: counts for all ten roster accounts if official Containment rules permit draws.
- `no_contest`: does not count.

Only a trusted, server-authenticated terminal result for an official Containment Competitive match is eligible. Community Server matches, cancelled matches, allocation failures, abandoned pre-start matches, and untrusted client-submitted results must not advance calibration.

## Required persistence and idempotency

When the Competitive rating domain is implemented:

1. Maintain a per-account calibration cycle with a target of 10 completed matches.
2. Record a durable per-player/per-match completion ledger with a unique constraint on `(match_id, account_id)`, so retries and duplicate lifecycle delivery cannot increment progress twice.
3. In the same PostgreSQL transaction that accepts the authoritative Containment result, insert the ten eligible player ledger rows and update active calibration progress.
4. Enforce that the match roster is exactly ten distinct accounts and matches the trusted result's match ID.
5. Keep initial calibration and voluntary recalibration cycle identity separate; a player cannot have two active calibration cycles of the same type.
6. When the tenth eligible match is recorded, close that calibration cycle exactly once and calculate/publish the resulting MMR through the rating subsystem.
7. Do not count `no_contest` or any match that never reached a trusted started state and accepted terminal result.
8. Do not accept Community Server match results into the official Competitive rating/calibration domain.

## Voluntary recalibration

Voluntary recalibration remains optional. The selected product rule is one personal availability cycle every 365 days, with a 14-calendar-day activation window. It requires 10 completed official Containment Competitive matches, regardless of the win/loss ratio. The exact timestamp from which the 365-day interval is measured remains a separate product detail and must not be guessed by implementation.

## Current implementation boundary

The current repository already has a durable ten-player queue and server allocation lifecycle for the Containment playlist, but it does not yet implement the full Competitive feature set: Party-aware queueing, MMR/rank-confidence matching, progressive MMR widening, MMR-balanced teams, cross-region fallback consent, official rating calculations, calibration progress, or the associated player-facing read models.

The existing queue's randomized 5+5 assignment is only a temporary formation policy. It must be replaced by the approved MMR-balancing policy before enabling ranked Competitive play.

Implementation of calibration must follow the official result/rating domain. Add the PostgreSQL migration, transactional result-to-calibration integration, API/read model for progress, and PostgreSQL integration tests for wins/losses/draw/no-contest, duplicate result replay, ten-player roster validation, and transaction rollback.

## Product constants

- Initial calibration target: 10 completed official Containment Competitive matches.
- Voluntary recalibration target: 10 completed official Containment Competitive matches.
- Wins required: none.
- Losses allowed: all 10, without preventing calibration completion.
