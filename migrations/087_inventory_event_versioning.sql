-- Replace caller-controlled timestamp matching with an explicit per-item event version.
-- Backfill only when the historical event chain is complete and unambiguous; otherwise
-- abort the migration rather than guessing at audit order or silently accepting orphan rows.

ALTER TABLE public.player_inventory_events
  ADD COLUMN IF NOT EXISTS item_version BIGINT;

DO $backfill$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.player_inventory_items AS item
    LEFT JOIN (
      SELECT item_instance_id, COUNT(*)::BIGINT AS event_count
      FROM public.player_inventory_events
      GROUP BY item_instance_id
    ) AS history ON history.item_instance_id = item.item_instance_id
    WHERE COALESCE(history.event_count, 0) <> item.version
  ) THEN
    RAISE EXCEPTION
      'Cannot backfill player inventory event versions: event count does not match item version.';
  END IF;

  IF EXISTS (
    WITH ordered AS (
      SELECT
        event.*,
        ROW_NUMBER() OVER (
          PARTITION BY event.item_instance_id
          ORDER BY event.occurred_at, event.event_id
        ) AS sequence_number,
        COUNT(*) OVER (PARTITION BY event.item_instance_id) AS event_count,
        LAG(event.to_state) OVER (
          PARTITION BY event.item_instance_id
          ORDER BY event.occurred_at, event.event_id
        ) AS previous_to_state,
        LAG(event.occurred_at) OVER (
          PARTITION BY event.item_instance_id
          ORDER BY event.occurred_at, event.event_id
        ) AS previous_occurred_at
      FROM public.player_inventory_events AS event
    )
    SELECT 1
    FROM ordered AS event
    JOIN public.player_inventory_items AS item
      ON item.item_instance_id = event.item_instance_id
    WHERE
      (event.sequence_number = 1 AND (
        event.event_type <> 'granted'
        OR event.from_state IS NOT NULL
        OR event.to_state <> 'available'
      ))
      OR (event.sequence_number > 1 AND (
        event.event_type = 'granted'
        OR event.from_state IS DISTINCT FROM event.previous_to_state
        OR event.occurred_at <= event.previous_occurred_at
      ))
      OR (event.sequence_number = event.event_count
        AND event.to_state IS DISTINCT FROM item.state)
  ) THEN
    RAISE EXCEPTION
      'Cannot backfill player inventory event versions: historical state chain is ambiguous or inconsistent.';
  END IF;
END;
$backfill$;

-- This migration-only backfill is the sole controlled exception to the
-- append-only event trigger. The table is locked by the preceding ALTER TABLE
-- and the trigger is re-enabled before the migration transaction can commit.
ALTER TABLE public.player_inventory_events
  DISABLE TRIGGER player_inventory_events_no_row_mutation;

WITH ranked AS (
  SELECT
    event_id,
    ROW_NUMBER() OVER (
      PARTITION BY item_instance_id
      ORDER BY occurred_at, event_id
    ) AS item_version
  FROM public.player_inventory_events
)
UPDATE public.player_inventory_events AS event
SET item_version = ranked.item_version
FROM ranked
WHERE ranked.event_id = event.event_id;

ALTER TABLE public.player_inventory_events
  ENABLE TRIGGER player_inventory_events_no_row_mutation;

ALTER TABLE public.player_inventory_events
  ALTER COLUMN item_version SET NOT NULL;

ALTER TABLE public.player_inventory_events
  ADD CONSTRAINT player_inventory_events_item_version_check
  CHECK (
    item_version > 0
    AND (
      (event_type = 'granted' AND item_version = 1)
      OR (event_type <> 'granted' AND item_version > 1)
    )
  );

CREATE UNIQUE INDEX IF NOT EXISTS player_inventory_events_item_version_uidx
  ON public.player_inventory_events (item_instance_id, item_version);

COMMENT ON COLUMN public.player_inventory_events.item_version IS
  'Exact owned-item version produced by this event; one event per item version, independent of caller-supplied timestamps.';

-- Require the event version to exist on the item and form a contiguous state chain.
CREATE OR REPLACE FUNCTION public.require_player_inventory_event_version()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
DECLARE
  current_item_version BIGINT;
  current_item_state TEXT;
  previous_event_state TEXT;
BEGIN
  SELECT item.version, item.state
    INTO current_item_version, current_item_state
    FROM public.player_inventory_items AS item
   WHERE item.item_instance_id = NEW.item_instance_id
     AND item.account_id = NEW.account_id;

  IF NOT FOUND OR NEW.item_version > current_item_version THEN
    RAISE EXCEPTION 'Inventory event version must belong to an existing item version.'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.event_type = 'granted' THEN
    IF NEW.item_version <> 1
       OR NEW.from_state IS NOT NULL
       OR NEW.to_state <> 'available' THEN
      RAISE EXCEPTION 'Inventory grant event must be the initial item version.'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    SELECT event.to_state
      INTO previous_event_state
      FROM public.player_inventory_events AS event
     WHERE event.item_instance_id = NEW.item_instance_id
       AND event.item_version = NEW.item_version - 1;

    IF NOT FOUND OR previous_event_state IS DISTINCT FROM NEW.from_state THEN
      RAISE EXCEPTION 'Inventory event version must continue the previous event state.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  IF NEW.item_version = current_item_version
     AND NEW.to_state IS DISTINCT FROM current_item_state THEN
    RAISE EXCEPTION 'Latest inventory event state must match the owned-item projection.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.require_player_inventory_event_version() FROM PUBLIC;

DROP TRIGGER IF EXISTS player_inventory_events_version_guard
  ON public.player_inventory_events;
CREATE CONSTRAINT TRIGGER player_inventory_events_version_guard
  AFTER INSERT ON public.player_inventory_events
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.require_player_inventory_event_version();

-- Match each item update to exactly one event carrying that exact new version.
CREATE OR REPLACE FUNCTION public.require_player_inventory_state_event()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
DECLARE
  expected_event_type TEXT;
  matching_event_count BIGINT;
BEGIN
  expected_event_type := CASE
    WHEN OLD.state = 'available' AND NEW.state = 'locked' THEN 'locked'
    WHEN OLD.state = 'locked' AND NEW.state = 'available' THEN 'unlocked'
    WHEN OLD.state IN ('available', 'locked') AND NEW.state = 'consumed' THEN 'consumed'
    WHEN OLD.state IN ('available', 'locked') AND NEW.state = 'revoked' THEN 'revoked'
    ELSE NULL
  END;

  SELECT COUNT(*)
    INTO matching_event_count
    FROM public.player_inventory_events AS event
   WHERE event.item_instance_id = NEW.item_instance_id
     AND event.account_id = NEW.account_id
     AND event.item_version = NEW.version
     AND event.event_type = expected_event_type
     AND event.from_state = OLD.state
     AND event.to_state = NEW.state;

  IF expected_event_type IS NULL
     OR NEW.version <> OLD.version + 1
     OR matching_event_count <> 1 THEN
    RAISE EXCEPTION 'Inventory state transition requires exactly one event for its exact item version.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.require_player_inventory_state_event() FROM PUBLIC;
