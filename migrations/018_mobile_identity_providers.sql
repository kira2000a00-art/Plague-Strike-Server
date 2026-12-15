-- Extend account identity linking to mobile identity providers.
-- Admission proof verification remains restricted to the provider adapters that
-- explicitly implement the match-admission trust contract.
ALTER TABLE account_platform_identities
  DROP CONSTRAINT account_platform_identities_provider_check;
ALTER TABLE account_platform_identities
  ADD CONSTRAINT account_platform_identities_provider_check
  CHECK (provider IN ('steam', 'eos', 'apple', 'google'));

ALTER TABLE account_identity_link_challenges
  DROP CONSTRAINT account_identity_link_challenges_provider_check;
ALTER TABLE account_identity_link_challenges
  ADD CONSTRAINT account_identity_link_challenges_provider_check
  CHECK (provider IN ('steam', 'eos', 'apple', 'google'));

ALTER TABLE account_identity_audit_events
  DROP CONSTRAINT account_identity_audit_events_provider_check;
ALTER TABLE account_identity_audit_events
  ADD CONSTRAINT account_identity_audit_events_provider_check
  CHECK (provider IN ('steam', 'eos', 'apple', 'google'));
