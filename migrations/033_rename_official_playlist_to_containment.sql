-- Rename the existing official 5v5 playlist from its prototype ID to Containment.
-- Keep historical migrations immutable; this forward migration upgrades existing rows.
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
