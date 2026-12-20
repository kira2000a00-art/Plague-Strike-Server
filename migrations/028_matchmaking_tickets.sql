-- Extend the shared session limiter with a separate matchmaking bucket.
ALTER TABLE session_rate_limit_buckets
  DROP CONSTRAINT IF EXISTS session_rate_limit_buckets_action_check;
ALTER TABLE session_rate_limit_buckets
  ADD CONSTRAINT session_rate_limit_buckets_action_check
  CHECK (action IN ('extend', 'rotate', 'revoke', 'admission', 'matchmaking'));

-- Durable player matchmaking queue tickets.
-- Tickets are created only through authenticated PSZ sessions. A trusted matcher
-- may later claim waiting rows with SKIP LOCKED and bind them to a match.
CREATE TABLE IF NOT EXISTS matchmaking_tickets (
  ticket_id UUID PRIMARY KEY,
  account_id TEXT NOT NULL CHECK (
    length(account_id) BETWEEN 1 AND 256 AND account_id !~ '[^A-Za-z0-9._:-]'
  ),
  request_id TEXT NOT NULL CHECK (
    length(request_id) BETWEEN 1 AND 128 AND request_id !~ '[^A-Za-z0-9._:-]'
  ),
  region TEXT NOT NULL CHECK (region IN (
    'europe', 'north_america', 'south_america', 'asia',
    'oceania', 'middle_east', 'africa'
  )),
  playlist TEXT NOT NULL CHECK (playlist ~ '^[A-Za-z0-9._-]{1,64}$'),
  build_id TEXT NOT NULL CHECK (build_id ~ '^[A-Za-z0-9._+-]{1,128}$'),
  status TEXT NOT NULL DEFAULT 'waiting'
    CHECK (status IN ('waiting', 'matched', 'cancelled', 'expired')),
  match_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  CHECK (expires_at > created_at),
  CHECK ((status = 'matched' AND match_id IS NOT NULL) OR
         (status <> 'matched' AND match_id IS NULL)),
  UNIQUE (account_id, request_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS matchmaking_tickets_one_waiting_per_account_uidx
  ON matchmaking_tickets (account_id)
  WHERE status = 'waiting';

CREATE INDEX IF NOT EXISTS matchmaking_tickets_queue_idx
  ON matchmaking_tickets (region, playlist, build_id, created_at, ticket_id)
  WHERE status = 'waiting';

CREATE INDEX IF NOT EXISTS matchmaking_tickets_expiry_idx
  ON matchmaking_tickets (expires_at)
  WHERE status = 'waiting';
