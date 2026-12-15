-- Canonical PSZ account records. Backfill existing account IDs before new FK constraints.
CREATE TABLE IF NOT EXISTS accounts (
  account_id TEXT PRIMARY KEY CHECK (
    length(account_id) BETWEEN 1 AND 256 AND account_id !~ '[^A-Za-z0-9._:-]'
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

INSERT INTO accounts (account_id)
SELECT account_id FROM account_platform_identities
UNION SELECT account_id FROM account_sessions
UNION SELECT account_id FROM match_allocations
UNION SELECT account_id FROM admission_reservations
UNION SELECT account_id FROM consumed_admission_grants
UNION SELECT account_id FROM account_identity_link_challenges
UNION SELECT account_id FROM account_identity_audit_events
ON CONFLICT (account_id) DO NOTHING;

ALTER TABLE account_platform_identities
  ADD CONSTRAINT account_platform_identities_account_fk
  FOREIGN KEY (account_id) REFERENCES accounts(account_id) ON DELETE RESTRICT;

ALTER TABLE account_sessions
  ADD CONSTRAINT account_sessions_account_fk
  FOREIGN KEY (account_id) REFERENCES accounts(account_id) ON DELETE RESTRICT;
