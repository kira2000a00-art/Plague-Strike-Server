-- Bind each pending account-link challenge to the provider selected at creation.
-- Any pre-existing unconsumed challenge predates provider binding and is invalidated.
ALTER TABLE account_identity_link_challenges
  ADD COLUMN provider TEXT;

UPDATE account_identity_link_challenges
SET consumed_at = clock_timestamp()
WHERE provider IS NULL AND consumed_at IS NULL;

ALTER TABLE account_identity_link_challenges
  ALTER COLUMN provider SET NOT NULL;

ALTER TABLE account_identity_link_challenges
  ADD CONSTRAINT account_identity_link_challenges_provider_check
  CHECK (provider IN ('steam', 'eos'));
