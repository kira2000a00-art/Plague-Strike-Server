-- Purchase-origin inventory grants are disabled until provider receipt verification,
-- refund handling, and reconciliation are implemented end-to-end.
ALTER TABLE public.player_inventory_items
  ADD CONSTRAINT player_inventory_items_purchase_origin_disabled
  CHECK (origin <> 'purchase') NOT VALID;

ALTER TABLE public.player_inventory_items
  VALIDATE CONSTRAINT player_inventory_items_purchase_origin_disabled;
