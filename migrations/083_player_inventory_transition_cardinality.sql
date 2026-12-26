-- Require exactly one audit event and one version increment for every state transition.
-- This closes duplicate-event and stale-version gaps left by the shape-only state guard.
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
     AND event.event_type = expected_event_type
     AND event.from_state = OLD.state
     AND event.to_state = NEW.state
     -- The store updates the projection before appending the event in the same
     -- transaction. Exclude identical transitions from earlier lock/unlock cycles.
     AND event.occurred_at >= NEW.updated_at;

  IF expected_event_type IS NULL
     OR NEW.version <> OLD.version + 1
     OR matching_event_count <> 1 THEN
    RAISE EXCEPTION 'Inventory state transition requires exactly one matching audit event and one version increment.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.require_player_inventory_state_event() FROM PUBLIC;
