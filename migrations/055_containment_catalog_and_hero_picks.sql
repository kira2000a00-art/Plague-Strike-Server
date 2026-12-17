-- Versioned, immutable Containment catalogs and match-bound hero selections.
-- Gameplay simulation remains on the authoritative Dedicated Server.
CREATE TABLE game_catalog_releases (
  catalog_release_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  playlist TEXT NOT NULL CHECK (playlist = 'containment'),
  version INTEGER NOT NULL CHECK (version >= 1),
  state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft', 'published', 'retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  published_at TIMESTAMPTZ,
  UNIQUE (playlist, version),
  UNIQUE (catalog_release_id, playlist),
  CHECK ((state = 'draft' AND published_at IS NULL) OR
         (state IN ('published', 'retired') AND published_at IS NOT NULL))
);
CREATE TABLE game_catalog_entries (
  catalog_release_id UUID NOT NULL REFERENCES game_catalog_releases(catalog_release_id) ON DELETE RESTRICT,
  category TEXT NOT NULL CHECK (category IN ('hero','ability','item','map','creep','neutral_camp','boss')),
  entity_id TEXT NOT NULL CHECK (entity_id ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  definition JSONB NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (catalog_release_id, category, entity_id)
);
CREATE INDEX game_catalog_entries_category_idx ON game_catalog_entries (catalog_release_id, category, entity_id);
CREATE TABLE matchmaking_match_catalogs (
  match_id UUID PRIMARY KEY REFERENCES matchmaking_matches(match_id) ON DELETE RESTRICT,
  catalog_release_id UUID NOT NULL REFERENCES game_catalog_releases(catalog_release_id) ON DELETE RESTRICT,
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (match_id, catalog_release_id)
);
CREATE TABLE matchmaking_match_hero_picks (
  match_id UUID NOT NULL,
  account_id TEXT NOT NULL,
  catalog_release_id UUID NOT NULL,
  catalog_category TEXT NOT NULL DEFAULT 'hero' CHECK (catalog_category = 'hero'),
  hero_id TEXT NOT NULL,
  picked_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (match_id, account_id),
  UNIQUE (match_id, hero_id),
  FOREIGN KEY (match_id, account_id) REFERENCES matchmaking_match_players(match_id, account_id) ON DELETE RESTRICT,
  FOREIGN KEY (match_id, catalog_release_id) REFERENCES matchmaking_match_catalogs(match_id, catalog_release_id) ON DELETE RESTRICT,
  FOREIGN KEY (catalog_release_id, catalog_category, hero_id) REFERENCES game_catalog_entries(catalog_release_id, category, entity_id) ON DELETE RESTRICT
);
CREATE INDEX matchmaking_match_hero_picks_release_idx ON matchmaking_match_hero_picks (catalog_release_id, hero_id);

CREATE OR REPLACE FUNCTION guard_game_catalog_release_mutation()
RETURNS trigger LANGUAGE plpgsql AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.state <> 'draft' THEN RAISE EXCEPTION 'Published or retired catalog releases are immutable.' USING ERRCODE = '23514'; END IF;
    RETURN OLD;
  END IF;
  IF OLD.state = 'draft' THEN
    IF NEW.state = 'published' THEN NEW.published_at := COALESCE(NEW.published_at, clock_timestamp());
    ELSIF NEW.state <> 'draft' THEN RAISE EXCEPTION 'A draft catalog can only transition to published.' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.state = 'published' AND NEW.state = 'retired'
     AND NEW.catalog_release_id = OLD.catalog_release_id AND NEW.playlist = OLD.playlist
     AND NEW.version = OLD.version AND NEW.created_at = OLD.created_at
     AND NEW.published_at = OLD.published_at THEN RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Published catalog releases are immutable; only retirement is allowed.' USING ERRCODE = '23514';
END;
$function$;
CREATE TRIGGER game_catalog_releases_mutation_guard
BEFORE UPDATE OR DELETE ON game_catalog_releases
FOR EACH ROW EXECUTE FUNCTION guard_game_catalog_release_mutation();

CREATE OR REPLACE FUNCTION guard_game_catalog_entry_mutation()
RETURNS trigger LANGUAGE plpgsql AS $function$
DECLARE release_state TEXT; target_release_id UUID;
BEGIN
  target_release_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.catalog_release_id ELSE NEW.catalog_release_id END;
  SELECT state INTO release_state FROM game_catalog_releases
   WHERE catalog_release_id = target_release_id FOR SHARE;
  IF release_state IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'Catalog entries can only be changed while their release is draft.' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$function$;
CREATE TRIGGER game_catalog_entries_mutation_guard
BEFORE INSERT OR UPDATE OR DELETE ON game_catalog_entries
FOR EACH ROW EXECUTE FUNCTION guard_game_catalog_entry_mutation();

CREATE OR REPLACE FUNCTION guard_match_catalog_assignment()
RETURNS trigger LANGUAGE plpgsql AS $function$
DECLARE release_state TEXT; match_state TEXT; match_playlist TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'A match catalog assignment is immutable.' USING ERRCODE = '23514'; END IF;
  SELECT state INTO release_state FROM game_catalog_releases WHERE catalog_release_id = NEW.catalog_release_id FOR SHARE;
  SELECT status, playlist INTO match_state, match_playlist FROM matchmaking_matches WHERE match_id = NEW.match_id FOR UPDATE;
  IF release_state <> 'published' THEN RAISE EXCEPTION 'Only a published catalog can be assigned to a match.' USING ERRCODE = '23514'; END IF;
  IF match_playlist NOT IN ('containment', 'mutation-wars') THEN RAISE EXCEPTION 'Catalog assignment is only valid for the official Containment playlist.' USING ERRCODE = '23514'; END IF;
  IF match_state NOT IN ('allocation_pending', 'allocated') THEN
    RAISE EXCEPTION 'A catalog can only be assigned before a match starts.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;
CREATE TRIGGER matchmaking_match_catalogs_assignment_guard
BEFORE INSERT OR UPDATE OR DELETE ON matchmaking_match_catalogs
FOR EACH ROW EXECUTE FUNCTION guard_match_catalog_assignment();

CREATE OR REPLACE FUNCTION guard_match_hero_pick_insert()
RETURNS trigger LANGUAGE plpgsql AS $function$
DECLARE match_state TEXT; release_state TEXT;
BEGIN
  IF TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'A hero selection is locked for the duration of the match.' USING ERRCODE = '23514'; END IF;
  SELECT status INTO match_state FROM matchmaking_matches WHERE match_id = NEW.match_id FOR UPDATE;
  SELECT state INTO release_state FROM game_catalog_releases WHERE catalog_release_id = NEW.catalog_release_id FOR SHARE;
  IF match_state NOT IN ('allocation_pending', 'allocated') THEN
    RAISE EXCEPTION 'Hero selection is closed after the match starts.' USING ERRCODE = '23514';
  END IF;
  IF release_state NOT IN ('published', 'retired') THEN RAISE EXCEPTION 'Hero selection requires a catalog release already assigned to this match.' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END;
$function$;
CREATE TRIGGER matchmaking_match_hero_picks_insert_guard
BEFORE INSERT OR UPDATE OR DELETE ON matchmaking_match_hero_picks
FOR EACH ROW EXECUTE FUNCTION guard_match_hero_pick_insert();
