-- Preserve the SteamID-to-canonical-account association at the database boundary.
-- The API role can DELETE identity rows for the authenticated unlink workflow, but
-- direct SQL must not detach a Steam identity while provider-owned inventory remains.
CREATE OR REPLACE FUNCTION public.reject_steam_identity_delete_with_inventory()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF OLD.provider = 'steam'
     AND public.psz_account_has_steam_inventory(OLD.account_id) THEN
    RAISE EXCEPTION 'Steam identity cannot be deleted while Steam-authoritative inventory exists for the account.'
      USING ERRCODE = '55000';
  END IF;

  RETURN OLD;
END;
$function$;

REVOKE ALL ON FUNCTION public.reject_steam_identity_delete_with_inventory() FROM PUBLIC;

DROP TRIGGER IF EXISTS account_platform_identities_steam_inventory_delete_guard
  ON public.account_platform_identities;
CREATE TRIGGER account_platform_identities_steam_inventory_delete_guard
  BEFORE DELETE ON public.account_platform_identities
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_steam_identity_delete_with_inventory();
