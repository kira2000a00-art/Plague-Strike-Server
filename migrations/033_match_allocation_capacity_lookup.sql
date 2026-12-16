-- Support the capacity planner's correlated anti-join from pending matches
-- to still-active allocations. The partial predicate keeps terminal allocation
-- history out of this lookup index.
CREATE INDEX IF NOT EXISTS match_allocations_active_match_lookup_idx
  ON match_allocations (match_id, expires_at)
  WHERE status = 'allocated';
