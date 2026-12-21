-- Account-scoped active-match lookups must not scan the complete historical roster.
-- The queue intake path joins matchmaking_match_players to matchmaking_matches
-- by account_id when rejecting players who already have an active match.
CREATE INDEX IF NOT EXISTS matchmaking_match_players_account_match_idx
  ON matchmaking_match_players (account_id, match_id);
