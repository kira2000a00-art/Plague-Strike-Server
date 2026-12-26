-- Provider-neutral definitions for appearance-only cosmetic items.
-- Categories are data, not a hard-coded CHECK list, so new cosmetic families
-- can be added without changing the cosmetic_definitions table.
-- Owned item instances, purchases, Steam ItemDef mappings and market sync
-- remain separate future work. No gameplay modifiers are stored here.

CREATE TABLE IF NOT EXISTS cosmetic_categories (
  category_key TEXT PRIMARY KEY CHECK (
    category_key ~ '^[a-z][a-z0-9_]{0,63}$'
  ),
  display_name TEXT NOT NULL CHECK (
    length(btrim(display_name)) BETWEEN 1 AND 80
  ),
  description TEXT CHECK (
    description IS NULL OR length(description) <= 500
  ),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO cosmetic_categories (category_key, display_name, description)
VALUES
  ('character_outfit', 'Character outfit', 'One complete character appearance; not separately tradable clothing parts.'),
  ('weapon_finish', 'Weapon finish', 'Appearance-only finish for a firearm.'),
  ('melee_finish', 'Melee finish', 'Appearance-only model or finish for a knife or other melee weapon; gameplay parameters are defined separately.'),
  ('spray', 'Spray / graffiti', 'A visual spray or graffiti decal used in a match.'),
  ('sticker', 'Sticker', 'A decorative sticker applied to a supported weapon or item.'),
  ('weapon_charm', 'Weapon charm', 'A decorative charm attached to a supported weapon.'),
  ('gloves', 'Gloves', 'An appearance-only pair of character gloves.'),
  ('profile_background', 'Profile background', 'A decorative background for the player profile.'),
  ('avatar_frame', 'Avatar frame', 'A decorative frame around the player avatar.'),
  ('player_emblem', 'Player emblem', 'A decorative emblem displayed on the player profile.'),
  ('player_title', 'Player title', 'A display title shown on the player profile.'),
  ('medal', 'Medal', 'A visual medal or commemorative profile award.')
ON CONFLICT (category_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS cosmetic_definitions (
  cosmetic_id TEXT PRIMARY KEY CHECK (
    cosmetic_id ~ '^[a-z0-9][a-z0-9._-]{0,95}$'
  ),
  category TEXT NOT NULL REFERENCES cosmetic_categories(category_key)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  display_name TEXT NOT NULL CHECK (
    length(btrim(display_name)) BETWEEN 1 AND 120
  ),
  description TEXT CHECK (
    description IS NULL OR length(description) <= 1000
  ),
  presentation_key TEXT NOT NULL CHECK (
    presentation_key ~ '^[a-z0-9][a-z0-9._/-]{0,191}$'
  ),
  steam_market_eligible BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS cosmetic_definitions_active_category_idx
  ON cosmetic_definitions (category, cosmetic_id)
  WHERE is_active = TRUE;

COMMENT ON TABLE cosmetic_categories IS
  'Extensible allowlisted cosmetic category dictionary. New categories are introduced by reviewed migrations.';
COMMENT ON TABLE cosmetic_definitions IS
  'Canonical cosmetic catalog. Contains appearance-only definitions, not owned instances or gameplay modifiers.';
COMMENT ON COLUMN cosmetic_definitions.category IS
  'Foreign key to cosmetic_categories; category membership does not grant gameplay effects.';
COMMENT ON COLUMN cosmetic_definitions.steam_market_eligible IS
  'Catalog allowlist flag only; it does not enable Steam Community Market trading or prove Steamworks eligibility.';
COMMENT ON COLUMN cosmetic_definitions.presentation_key IS
  'Stable internal asset/presentation key; not a client-supplied filesystem path or URL.';
