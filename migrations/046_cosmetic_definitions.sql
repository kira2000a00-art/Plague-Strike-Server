-- Provider-neutral definitions for complete character outfits and weapon finishes.
-- Owned item instances, purchases, Steam ItemDef mappings and market synchronization
-- are intentionally separate future work; this table contains no gameplay modifiers.
CREATE TABLE IF NOT EXISTS cosmetic_definitions (
  cosmetic_id TEXT PRIMARY KEY CHECK (
    cosmetic_id ~ '^[a-z0-9][a-z0-9._-]{0,95}$'
  ),
  category TEXT NOT NULL CHECK (
    category IN ('character_outfit', 'weapon_finish')
  ),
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

COMMENT ON TABLE cosmetic_definitions IS
  'Canonical cosmetic catalog. Contains appearance-only definitions, not owned instances or gameplay modifiers.';
COMMENT ON COLUMN cosmetic_definitions.category IS
  'character_outfit is one complete outfit; weapon_finish changes appearance only.';
COMMENT ON COLUMN cosmetic_definitions.steam_market_eligible IS
  'Catalog allowlist flag only; it does not enable Steam Community Market trading or prove Steamworks eligibility.';
COMMENT ON COLUMN cosmetic_definitions.presentation_key IS
  'Stable internal asset/presentation key; not a client-supplied filesystem path or URL.';
