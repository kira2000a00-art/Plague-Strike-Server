-- Move the official matchmaking playlist from the retired identifier to containment.
-- Tickets have a generic playlist check, so migrate waiting and historical ticket rows too.
UPDATE matchmaking_tickets
SET playlist = 'containment', updated_at = clock_timestamp()
WHERE playlist = 'mutation-wars';

-- Keep the historical migration 029 immutable; this migration upgrades existing databases.
ALTER TABLE matchmaking_matches
  DROP CONSTRAINT IF EXISTS matchmaking_matches_playlist_check;

UPDATE matchmaking_matches
SET playlist = 'containment'
WHERE playlist = 'mutation-wars';

ALTER TABLE matchmaking_matches
  ADD CONSTRAINT matchmaking_matches_playlist_check
  CHECK (playlist = 'containment');
