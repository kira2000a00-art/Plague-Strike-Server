-- Make inventory audit and idempotency ledgers append-only at the database layer.
-- Runtime grants must still deny UPDATE/DELETE/TRUNCATE; triggers provide defense in depth.

CREATE OR REPLACE FUNCTION public.reject_player_inventory_ledger_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Player inventory ledger rows are append-only.'
    USING ERRCODE = '55000';
END;
$$;

REVOKE ALL ON FUNCTION public.reject_player_inventory_ledger_mutation() FROM PUBLIC;

DROP TRIGGER IF EXISTS player_inventory_events_no_row_mutation
  ON public.player_inventory_events;
CREATE TRIGGER player_inventory_events_no_row_mutation
  BEFORE UPDATE OR DELETE ON public.player_inventory_events
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_player_inventory_ledger_mutation();

DROP TRIGGER IF EXISTS player_inventory_events_no_truncate
  ON public.player_inventory_events;
CREATE TRIGGER player_inventory_events_no_truncate
  BEFORE TRUNCATE ON public.player_inventory_events
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.reject_player_inventory_ledger_mutation();

DROP TRIGGER IF EXISTS player_inventory_operations_no_row_mutation
  ON public.player_inventory_operations;
CREATE TRIGGER player_inventory_operations_no_row_mutation
  BEFORE UPDATE OR DELETE ON public.player_inventory_operations
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_player_inventory_ledger_mutation();

DROP TRIGGER IF EXISTS player_inventory_operations_no_truncate
  ON public.player_inventory_operations;
CREATE TRIGGER player_inventory_operations_no_truncate
  BEFORE TRUNCATE ON public.player_inventory_operations
  FOR EACH STATEMENT
  EXECUTE FUNCTION public.reject_player_inventory_ledger_mutation();

COMMENT ON FUNCTION public.reject_player_inventory_ledger_mutation() IS
  'Rejects UPDATE, DELETE, and TRUNCATE on append-only player inventory audit/idempotency ledgers.';
