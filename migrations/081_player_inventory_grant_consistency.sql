-- Enforce a complete grant/revoke ledger tuple at transaction commit.
-- Deferred checks allow the store to insert operation, item and event in sequence.
CREATE OR REPLACE FUNCTION public.require_player_inventory_operation_consistency()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
DECLARE
  checked_item_id UUID;
  checked_key TEXT;
  checked_operation_type TEXT;
BEGIN
  IF TG_TABLE_NAME = 'player_inventory_items' THEN
    checked_item_id := NEW.item_instance_id;
    checked_key := NEW.grant_idempotency_key;
    checked_operation_type := 'grant';
  ELSIF TG_TABLE_NAME = 'player_inventory_events' THEN
    IF NEW.event_type NOT IN ('granted', 'revoked') THEN
      RETURN NULL;
    END IF;
    checked_item_id := NEW.item_instance_id;
    checked_key := NEW.idempotency_key;
    checked_operation_type := CASE WHEN NEW.event_type = 'granted' THEN 'grant' ELSE 'revoke' END;
  ELSIF TG_TABLE_NAME = 'player_inventory_operations' THEN
    checked_item_id := NEW.result_item_instance_id;
    checked_key := NEW.idempotency_key;
    checked_operation_type := NEW.operation_type;
  ELSE
    RAISE EXCEPTION 'Unexpected inventory consistency trigger source.'
      USING ERRCODE = '23514';
  END IF;

  IF checked_operation_type = 'grant' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.player_inventory_items AS item
      JOIN public.player_inventory_events AS event
        ON event.item_instance_id = item.item_instance_id
       AND event.account_id = item.account_id
       AND event.event_type = 'granted'
       AND event.idempotency_key = item.grant_idempotency_key
      JOIN public.player_inventory_operations AS operation
        ON operation.result_item_instance_id = item.item_instance_id
       AND operation.operation_type = 'grant'
       AND operation.idempotency_key = item.grant_idempotency_key
       AND operation.actor_kind = event.actor_kind
       AND operation.actor_id IS NOT DISTINCT FROM event.actor_id
       AND operation.reason_code = event.reason_code
      WHERE item.item_instance_id = checked_item_id
        AND item.grant_idempotency_key = checked_key
        AND item.state = 'available'
    ) THEN
      RAISE EXCEPTION 'Inventory grant requires matching item, granted event and grant operation.'
        USING ERRCODE = '23514';
    END IF;
  ELSIF checked_operation_type = 'revoke' THEN
    IF NOT EXISTS (
      SELECT 1
      FROM public.player_inventory_items AS item
      JOIN public.player_inventory_events AS event
        ON event.item_instance_id = item.item_instance_id
       AND event.account_id = item.account_id
       AND event.event_type = 'revoked'
       AND event.idempotency_key = checked_key
      JOIN public.player_inventory_operations AS operation
        ON operation.result_item_instance_id = item.item_instance_id
       AND operation.operation_type = 'revoke'
       AND operation.idempotency_key = checked_key
       AND operation.actor_kind = event.actor_kind
       AND operation.actor_id IS NOT DISTINCT FROM event.actor_id
       AND operation.reason_code = event.reason_code
      WHERE item.item_instance_id = checked_item_id
        AND item.state = 'revoked'
    ) THEN
      RAISE EXCEPTION 'Inventory revoke requires matching item, revoked event and revoke operation.'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    RAISE EXCEPTION 'Unsupported inventory operation type in consistency check.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.require_player_inventory_operation_consistency() FROM PUBLIC;

DROP TRIGGER IF EXISTS player_inventory_items_grant_consistency
  ON public.player_inventory_items;
CREATE CONSTRAINT TRIGGER player_inventory_items_grant_consistency
  AFTER INSERT ON public.player_inventory_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.require_player_inventory_operation_consistency();

DROP TRIGGER IF EXISTS player_inventory_events_operation_consistency
  ON public.player_inventory_events;
CREATE CONSTRAINT TRIGGER player_inventory_events_operation_consistency
  AFTER INSERT ON public.player_inventory_events
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.event_type IN ('granted', 'revoked'))
  EXECUTE FUNCTION public.require_player_inventory_operation_consistency();

DROP TRIGGER IF EXISTS player_inventory_operations_consistency
  ON public.player_inventory_operations;
CREATE CONSTRAINT TRIGGER player_inventory_operations_consistency
  AFTER INSERT ON public.player_inventory_operations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.require_player_inventory_operation_consistency();
