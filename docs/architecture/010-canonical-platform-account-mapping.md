# Canonical platform account mapping

The trusted reservation resolver does not create PSZ accounts and does not trust account IDs from a client. After Steam/EOS proof verification, it asks `PostgresPlayerAccountIdentityStore` to find an existing link for the verified pair (provider, provider subject).

The database enforces:
- one PSZ account per provider subject;
- at most one identity from each provider linked to a PSZ account;
- provider restricted to `steam` or `eos`.

The adapter is intentionally read-only. Account creation, linking, unlinking, recovery, and conflict resolution require a separate authenticated workflow and audit trail. Until such a link exists, reservation issuance is denied.

Apply migration 005 after migrations 001–004.
