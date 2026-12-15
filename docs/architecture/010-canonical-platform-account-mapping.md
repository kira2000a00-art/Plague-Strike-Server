# Canonical platform account mapping

The trusted reservation resolver does not create PSZ accounts and does not trust account IDs from a client. For match admission, it currently resolves only through proof verifiers wired into the API runtime: Steam is wired; EOS is not currently wired. It asks `PostgresPlayerAccountIdentityStore` to resolve the verified pair (provider, provider subject). Apple/Google identities are used by the account-login layer and are not accepted as Dedicated Server admission proofs; see architecture documents 036 and 039.

The database enforces:
- one PSZ account per provider subject;
- at most one identity from each provider linked to a PSZ account;
- for the admission identity store, provider restricted to `steam` or `eos`. The shared `account_platform_identities` table was later extended by migration 018 to store `apple` and `google` account-login identities as well.

The admission adapter is intentionally read-only. Account creation and account-login identity management are handled by separate authenticated workflows. Steam/Apple/Google account linking, linked-identity listing, and fresh-proof unlink are now implemented in the account-link service; this does not make Apple/Google tokens valid admission proofs.

Apply migration 005 after migrations 001–004.
