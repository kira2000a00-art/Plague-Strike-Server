# Competitive calibration: ten completed ranked matches

## Status

Product rule recorded for backend implementation. This document does not claim that ranked calibration or MMR is implemented.

## Rule

Both initial Competitive calibration and an explicitly activated voluntary recalibration require exactly **10 completed official Competitive ranked matches**.

The counter measures completed matches, not wins:

- 5 wins + 5 losses = 10 matches.
- 7 wins + 3 losses = 10 matches.
- 2 wins + 8 losses = 10 matches.
- 10 losses = 10 matches.

Every eligible completed match contributes one completion to each of its ten roster accounts, independent of the match outcome for that account. The outcome is still an input to the rating calculation; it does not determine whether the match counts toward the ten-match requirement.

## Eligible outcomes

- `team_0_win`: counts for all ten roster accounts.
- `team_1_win`: counts for all ten roster accounts.
- `draw`: counts for all ten roster accounts if Competitive rules permit draws.
- `no_contest`: does not count.

Only a trusted, server-authenticated terminal result for an official Competitive match is eligible. Community-server matches, Mutation Wars matches, cancelled matches, allocation failures, abandoned pre-start matches, and untrusted client-submitted results must not advance calibration.

## Required persistence and idempotency

When the Competitive result domain is implemented:

1. Maintain a per-account calibration cycle with a target of 10 completed matches.
2. Record a durable per-player/per-match completion ledger with a unique constraint on (match_id, account_id), so retries and duplicate lifecycle delivery cannot increment progress twice.
3. In the same PostgreSQL transaction that accepts the authoritative Competitive result, insert the ten eligible player ledger rows and update the active calibration progress.
4. Enforce that the match roster is exactly ten distinct accounts and matches the trusted result's match ID.
5. Keep initial calibration and voluntary recalibration cycle identity separate; a player cannot have two active calibration cycles of the same type.
6. When the tenth eligible match is recorded, close that calibration cycle exactly once and calculate/publish the resulting MMR through the rating subsystem.
7. Do not count `no_contest` or any match that never reached a trusted started state and accepted terminal result.

## Integration boundary in the current repository

The existing match lifecycle currently persists terminal results for the `mutation-wars` playlist. The existing queue formation and result schema do not yet provide a separate official Competitive playlist/rating domain. Therefore the current Mutation Wars results must not be wired into Competitive calibration.

Implementation must follow creation of the official Competitive queue/match identity and rating domain. At that point add the PostgreSQL migration, transactional result-to-calibration integration, API/read model for progress, and PostgreSQL integration tests for wins/losses/draw/no-contest, duplicate result replay, ten-player roster validation, and transaction rollback.

## Product constants

- Initial calibration target: 10 completed official Competitive matches.
- Voluntary recalibration target: 10 completed official Competitive matches.
- Wins required: none.
- Losses allowed: all 10, without preventing completion of calibration.
