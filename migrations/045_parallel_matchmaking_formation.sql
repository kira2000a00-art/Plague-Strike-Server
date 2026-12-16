-- Parallelize trusted Mutation Wars match formation while preserving ordered, disjoint ticket batches.
CREATE INDEX IF NOT EXISTS matchmaking_tickets_mutation_wars_formation_idx
  ON matchmaking_tickets (region, build_id, created_at, ticket_id)
  INCLUDE (expires_at)
  WHERE status = 'waiting' AND playlist = 'mutation-wars';
