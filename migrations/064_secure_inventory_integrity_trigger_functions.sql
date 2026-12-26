-- Deferred integrity triggers read the owned-item and append-only ledgers.
-- Keep the worker role free of broad SELECT grants by executing only these
-- trigger checks with the migration-owned function privileges.
ALTER FUNCTION public.require_player_inventory_state_event()
  SECURITY DEFINER;
ALTER FUNCTION public.require_player_inventory_state_event()
  SET search_path TO pg_catalog, public;

ALTER FUNCTION public.require_player_inventory_operation_consistency()
  SECURITY DEFINER;
ALTER FUNCTION public.require_player_inventory_operation_consistency()
  SET search_path TO pg_catalog, public;

ALTER FUNCTION public.require_player_inventory_event_version()
  SECURITY DEFINER;
ALTER FUNCTION public.require_player_inventory_event_version()
  SET search_path TO pg_catalog, public;

REVOKE ALL ON FUNCTION public.require_player_inventory_state_event() FROM
  PUBLIC;
REVOKE ALL ON FUNCTION public.require_player_inventory_operation_consistency() FROM
  PUBLIC;
REVOKE ALL ON FUNCTION public.require_player_inventory_event_version() FROM
  PUBLIC;

COMMENT ON FUNCTION public.require_player_inventory_state_event() IS
  'Trigger-only SECURITY DEFINER integrity check; runtime roles must not invoke it directly.';
COMMENT ON FUNCTION public.require_player_inventory_operation_consistency() IS
  'Trigger-only SECURITY DEFINER integrity check; runtime roles must not invoke it directly.';
COMMENT ON FUNCTION public.require_player_inventory_event_version() IS
  'Trigger-only SECURITY DEFINER integrity check; runtime roles must not invoke it directly.';
