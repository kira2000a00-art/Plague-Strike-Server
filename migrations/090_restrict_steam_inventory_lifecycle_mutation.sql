-- The current inventory worker is authorized to mutate PSZ-issued instances only.
-- Steam-owned rows are provider projections and must not be changed by the PSZ worker.
-- A future provider importer must use a separately reviewed DB role and mutation path.
CREATE OR REPLACE FUNCTION public.reject_steam_inventory_lifecycle_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF OLD.ownership_authority = 'steam'
     AND (
       NEW.state IS DISTINCT FROM OLD.state
       OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.updated_at IS DISTINCT FROM OLD.updated_at
     ) THEN
    RAISE EXCEPTION 'Steam-authoritative inventory lifecycle is provider-managed and cannot be changed by the PSZ inventory worker.'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.reject_steam_inventory_lifecycle_mutation() FROM PUBLIC;

DROP TRIGGER IF EXISTS player_inventory_items_steam_lifecycle_immutable
  ON public.player_inventory_items;
CREATE TRIGGER player_inventory_items_steam_lifecycle_immutable
  BEFORE UPDATE ON public.player_inventory_items
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_steam_inventory_lifecycle_mutation();
