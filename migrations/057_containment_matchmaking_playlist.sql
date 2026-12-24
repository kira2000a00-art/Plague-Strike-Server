-- Move the official matchmaking playlist from the retired identifier to containment.
-- Keep the historical migration 029 immutable; this migration upgrades existing databases.
ALTER TABLE matchmaking_matches
  DROP CONSTRAINT IF EXISTS matchmaking_matches_playlist_check;

UPDATE matchmaking_matches
SET playlist = 'containment'
WHERE playlist = 'mutation-wars';

ALTER TABLE matchmaking_matches
  ADD CONSTRAINT matchmaking_matches_playlist_check
  CHECK (playlist = 'containment');
