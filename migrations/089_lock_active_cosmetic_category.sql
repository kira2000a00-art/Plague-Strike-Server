-- A category can be disabled independently of its individual definitions.
-- New grants must lock and validate both rows so category deactivation cannot race issuance.
CREATE OR REPLACE FUNCTION public.psz_inventory_lock_active_cosmetic_definition(p_cosmetic_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.cosmetic_definitions AS definition
    JOIN public.cosmetic_categories AS category
      ON category.category_key = definition.category
    WHERE definition.cosmetic_id = p_cosmetic_id
      AND definition.is_active = TRUE
      AND category.is_active = TRUE
    FOR SHARE OF definition, category
  );
$function$;

COMMENT ON FUNCTION public.psz_inventory_lock_active_cosmetic_definition(TEXT) IS
  'Locks an active cosmetic definition and its active category for the duration of a grant transaction.';
REVOKE ALL ON FUNCTION public.psz_inventory_lock_active_cosmetic_definition(TEXT) FROM PUBLIC;
