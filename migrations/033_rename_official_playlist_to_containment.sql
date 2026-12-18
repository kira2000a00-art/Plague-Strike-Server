-- Rename the prototype Competitive playlist identifier without rewriting applied history.
-- Existing rows are upgraded in place; migration 029 remains immutable.
ALTER TABLE matchmaking_matches
  DROP CONSTRAINT IF EXISTS matchmaking_matches_playlist_check;

UPDATE matchmaking_tickets
SET playlist = 'containment'
WHERE playlist = 'mutation-wars';

UPDATE matchmaking_matches
SET playlist = 'containment'
WHERE playlist = 'mutation-wars';

ALTER TABLE matchmaking_matches
  ADD CONSTRAINT matchmaking_matches_playlist_check
  CHECK (playlist = 'containment');
