-- A Steam-owned inventory projection must belong to an account with a linked Steam identity.
-- Lock the canonical account row so insertion serializes with migration 062's unlink guard:
-- whichever transaction obtains the row lock first determines whether the other may proceed.
CREATE OR REPLACE FUNCTION public.require_linked_steam_identity_for_inventory()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF NEW.ownership_authority = 'steam' THEN
    PERFORM 1
    FROM public.accounts AS account
    WHERE account.account_id = NEW.account_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Steam inventory requires an existing canonical account.'
        USING ERRCODE = '23503';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.account_platform_identities AS identity
      WHERE identity.account_id = NEW.account_id
        AND identity.provider = 'steam'
    ) THEN
      RAISE EXCEPTION 'Steam inventory requires a linked Steam identity for the canonical account.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.require_linked_steam_identity_for_inventory() FROM PUBLIC;

DROP TRIGGER IF EXISTS player_inventory_items_require_steam_identity
  ON public.player_inventory_items;
CREATE TRIGGER player_inventory_items_require_steam_identity
  BEFORE INSERT ON public.player_inventory_items
  FOR EACH ROW
  EXECUTE FUNCTION public.require_linked_steam_identity_for_inventory();
