-- Require every persisted inventory state transition to have its matching audit event.
-- The deferred check permits the store to update the projection and append its event
-- in either order inside one transaction, but rejects a state-only commit.
CREATE OR REPLACE FUNCTION public.require_player_inventory_state_event()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
DECLARE
  expected_event_type TEXT;
BEGIN
  expected_event_type := CASE
    WHEN OLD.state = 'available' AND NEW.state = 'locked' THEN 'locked'
    WHEN OLD.state = 'locked' AND NEW.state = 'available' THEN 'unlocked'
    WHEN OLD.state IN ('available', 'locked') AND NEW.state = 'consumed' THEN 'consumed'
    WHEN OLD.state IN ('available', 'locked') AND NEW.state = 'revoked' THEN 'revoked'
    ELSE NULL
  END;

  IF expected_event_type IS NULL OR NOT EXISTS (
    SELECT 1
    FROM public.player_inventory_events AS event
    WHERE event.item_instance_id = NEW.item_instance_id
      AND event.account_id = NEW.account_id
      AND event.event_type = expected_event_type
      AND event.from_state = OLD.state
      AND event.to_state = NEW.state
  ) THEN
    RAISE EXCEPTION 'Inventory state transition requires a matching audit event.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.require_player_inventory_state_event() FROM PUBLIC;

DROP TRIGGER IF EXISTS player_inventory_items_state_requires_event
  ON public.player_inventory_items;
CREATE CONSTRAINT TRIGGER player_inventory_items_state_requires_event
  AFTER UPDATE ON public.player_inventory_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (OLD.state IS DISTINCT FROM NEW.state)
  EXECUTE FUNCTION public.require_player_inventory_state_event();
