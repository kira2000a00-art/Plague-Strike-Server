-- Expose only a boolean Steam-ownership guard to the account API role.
-- The API must not receive SELECT access to player_inventory_items.
CREATE INDEX IF NOT EXISTS player_inventory_items_steam_account_idx
  ON public.player_inventory_items (account_id)
  WHERE ownership_authority = 'steam';

CREATE OR REPLACE FUNCTION public.psz_account_has_steam_inventory(p_account_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.player_inventory_items AS item
    WHERE item.account_id = p_account_id
      AND item.ownership_authority = 'steam'
  );
$function$;

COMMENT ON FUNCTION public.psz_account_has_steam_inventory(TEXT) IS
  'Returns only whether an account has any Steam-authoritative inventory row; used to prevent unlinking its Steam login identity.';

REVOKE ALL ON FUNCTION public.psz_account_has_steam_inventory(TEXT) FROM PUBLIC;
