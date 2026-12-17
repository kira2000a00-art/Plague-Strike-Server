-- First persistence layer for canonical player-owned cosmetic instances.
-- No API grants are made here. Runtime access is added only with a reviewed service contract.
-- Steam-owned instances are projections of provider-managed ownership, not PSZ-minted copies.

CREATE TABLE IF NOT EXISTS player_inventory_items (
  item_instance_id UUID PRIMARY KEY,
  account_id TEXT NOT NULL
    REFERENCES accounts (account_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  cosmetic_id TEXT NOT NULL
    REFERENCES cosmetic_definitions (cosmetic_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  ownership_authority TEXT NOT NULL CHECK (
    ownership_authority IN ('psz', 'steam')
  ),
  origin TEXT NOT NULL CHECK (
    origin IN ('reward', 'case', 'purchase', 'compensation', 'steam_import')
  ),
  state TEXT NOT NULL DEFAULT 'available' CHECK (
    state IN ('available', 'locked', 'consumed', 'revoked')
  ),
  provider_item_instance_id TEXT,
  provider_item_definition_id TEXT,
  grant_idempotency_key TEXT NOT NULL UNIQUE CHECK (
    length(btrim(grant_idempotency_key)) BETWEEN 1 AND 200
  ),
  version BIGINT NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),

  CONSTRAINT player_inventory_items_authority_source_check CHECK (
    (
      ownership_authority = 'psz'
      AND origin <> 'steam_import'
      AND provider_item_instance_id IS NULL
      AND provider_item_definition_id IS NULL
    )
    OR
    (
      ownership_authority = 'steam'
      AND origin = 'steam_import'
      AND provider_item_instance_id IS NOT NULL
      AND length(btrim(provider_item_instance_id)) BETWEEN 1 AND 200
      AND provider_item_definition_id IS NOT NULL
      AND length(btrim(provider_item_definition_id)) BETWEEN 1 AND 200
    )
  ),
  CONSTRAINT player_inventory_items_instance_account_uidx
    UNIQUE (item_instance_id, account_id)
);

-- A Steam item instance can appear only once in this PSZ ownership projection.
CREATE UNIQUE INDEX IF NOT EXISTS player_inventory_items_steam_instance_uidx
  ON player_inventory_items (provider_item_instance_id)
  WHERE ownership_authority = 'steam';

CREATE INDEX IF NOT EXISTS player_inventory_items_account_state_idx
  ON player_inventory_items (account_id, state, created_at DESC);

CREATE INDEX IF NOT EXISTS player_inventory_items_account_cosmetic_idx
  ON player_inventory_items (account_id, cosmetic_id)
  WHERE state IN ('available', 'locked');

CREATE TABLE IF NOT EXISTS player_inventory_events (
  event_id UUID PRIMARY KEY,
  item_instance_id UUID NOT NULL,
  account_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (
    event_type IN ('granted', 'locked', 'unlocked', 'consumed', 'revoked')
  ),
  actor_kind TEXT NOT NULL CHECK (
    actor_kind IN ('system', 'admin', 'provider')
  ),
  actor_id TEXT,
  reason_code TEXT NOT NULL CHECK (
    reason_code ~ '^[a-z][a-z0-9_]{0,63}$'
  ),
  idempotency_key TEXT NOT NULL UNIQUE CHECK (
    length(btrim(idempotency_key)) BETWEEN 1 AND 200
  ),
  from_state TEXT CHECK (
    from_state IS NULL OR from_state IN ('available', 'locked')
  ),
  to_state TEXT NOT NULL CHECK (
    to_state IN ('available', 'locked', 'consumed', 'revoked')
  ),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),

  CONSTRAINT player_inventory_events_item_owner_fk
    FOREIGN KEY (item_instance_id, account_id)
    REFERENCES player_inventory_items (item_instance_id, account_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,

  CONSTRAINT player_inventory_events_transition_check CHECK (
    (event_type = 'granted' AND from_state IS NULL AND to_state = 'available')
    OR (event_type = 'locked' AND from_state = 'available' AND to_state = 'locked')
    OR (event_type = 'unlocked' AND from_state = 'locked' AND to_state = 'available')
    OR (event_type = 'consumed' AND from_state IN ('available', 'locked') AND to_state = 'consumed')
    OR (event_type = 'revoked' AND from_state IN ('available', 'locked') AND to_state = 'revoked')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS player_inventory_events_one_grant_per_item_uidx
  ON player_inventory_events (item_instance_id)
  WHERE event_type = 'granted';

CREATE INDEX IF NOT EXISTS player_inventory_events_item_time_idx
  ON player_inventory_events (item_instance_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS player_inventory_events_account_time_idx
  ON player_inventory_events (account_id, occurred_at DESC);

COMMENT ON TABLE player_inventory_items IS
  'Canonical PSZ inventory projection of owned cosmetic instances. Catalog definitions are not ownership.';
COMMENT ON COLUMN player_inventory_items.ownership_authority IS
  'psz means the PSZ ledger owns issuance; steam means the instance is provider-managed and must be reconciled with Steam.';
COMMENT ON COLUMN player_inventory_items.grant_idempotency_key IS
  'Stable trusted-operation key preventing duplicate owned instances on retries.';
COMMENT ON TABLE player_inventory_events IS
  'Append-only inventory operation history. Runtime mutation permissions and service transactions must preserve append-only behavior.';
COMMENT ON COLUMN player_inventory_events.idempotency_key IS
  'Stable operation key preventing duplicate audit effects on retries.';
