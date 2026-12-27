-- Serialize cosmetic grants against concurrent catalog deactivation.
-- SECURITY DEFINER allows the inventory worker to take a row lock without
-- granting it UPDATE privilege on the catalog table.
CREATE OR REPLACE FUNCTION public.psz_inventory_lock_active_cosmetic_definition(p_cosmetic_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.cosmetic_definitions AS definition
    WHERE definition.cosmetic_id = p_cosmetic_id
      AND definition.is_active = TRUE
    FOR SHARE OF definition
  );
$function$;

REVOKE ALL ON FUNCTION public.psz_inventory_lock_active_cosmetic_definition(TEXT) FROM PUBLIC;
