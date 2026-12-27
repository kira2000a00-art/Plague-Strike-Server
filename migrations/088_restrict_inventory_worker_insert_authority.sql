-- The PSZ inventory worker may issue only PSZ-authoritative instances.
-- Provider-owned Steam projections require a separately reviewed importer role/path.
ALTER TABLE public.player_inventory_items
  ALTER COLUMN ownership_authority SET DEFAULT 'psz';

COMMENT ON COLUMN public.player_inventory_items.ownership_authority IS
  'psz is the default for the trusted PSZ grant worker; provider-authoritative values require a separately privileged provider-import path.';
