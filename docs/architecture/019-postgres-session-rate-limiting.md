# 019 — PostgreSQL session lifecycle rate limiting

Migration 013 adds shared atomic account/client buckets for session extension, token rotation and revocation. The limiter uses keyed SHA-256 digests; raw account IDs and client keys are not stored in this table.

Default per-minute thresholds:
- Extend: 30 per account, 120 per trusted client.
- Rotate: 10 per account, 60 per trusted client.
- Revoke: 10 per account, 60 per trusted client.

The client-key resolver must use trusted runtime metadata. Never trust arbitrary `X-Forwarded-For` values. A separate 32–512 character pepper is required. Expired buckets require periodic trusted cleanup.
