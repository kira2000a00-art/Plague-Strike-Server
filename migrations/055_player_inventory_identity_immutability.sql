-- Freeze ownership identity and provenance after issuance.
-- State lifecycle changes remain allowed; identity/source rewrites do not.
CREATE OR REPLACE FUNCTION public.reject_player_inventory_identity_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $function$
BEGIN
  IF NEW.item_instance_id IS DISTINCT FROM OLD.item_instance_id
     OR NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.cosmetic_id IS DISTINCT FROM OLD.cosmetic_id
     OR NEW.ownership_authority IS DISTINCT FROM OLD.ownership_authority
     OR NEW.origin IS DISTINCT FROM OLD.origin
     OR NEW.provider_item_instance_id IS DISTINCT FROM OLD.provider_item_instance_id
     OR NEW.provider_item_definition_id IS DISTINCT FROM OLD.provider_item_definition_id
     OR NEW.grant_idempotency_key IS DISTINCT FROM OLD.grant_idempotency_key
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Player inventory ownership identity and provenance are immutable.'
      USING ERRCODE = '55000';
  END IF;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.reject_player_inventory_identity_mutation() FROM PUBLIC;

DROP TRIGGER IF EXISTS player_inventory_items_identity_immutable
  ON public.player_inventory_items;
CREATE TRIGGER player_inventory_items_identity_immutable
  BEFORE UPDATE ON public.player_inventory_items
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_player_inventory_identity_mutation();
