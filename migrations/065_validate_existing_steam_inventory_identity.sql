-- Refuse to leave legacy Steam-owned inventory projections detached from a linked Steam identity.
-- Migration 063 protects future inserts; this check validates rows that predate that trigger.
DO $validation$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.player_inventory_items AS item
    WHERE item.ownership_authority = 'steam'
      AND NOT EXISTS (
        SELECT 1
        FROM public.account_platform_identities AS identity
        WHERE identity.account_id = item.account_id
          AND identity.provider = 'steam'
      )
  ) THEN
    RAISE EXCEPTION
      'Cannot continue: Steam-authoritative inventory exists without a linked Steam identity for its canonical account.';
  END IF;
END;
$validation$;
