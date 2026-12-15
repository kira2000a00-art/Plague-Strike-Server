-- Canonical PSZ account links to verified external platform identities.
-- Rows are created only by a separate authenticated account-linking workflow.
CREATE TABLE IF NOT EXISTS account_platform_identities (
  provider TEXT NOT NULL CHECK (provider IN ('steam', 'eos')),
  provider_subject TEXT NOT NULL,
  account_id TEXT NOT NULL,
  linked_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (provider, provider_subject),
  CONSTRAINT account_platform_identities_account_provider_uidx UNIQUE (account_id, provider)
);

CREATE INDEX IF NOT EXISTS account_platform_identities_account_idx
  ON account_platform_identities (account_id);
