# 017 — PostgreSQL Steam login rate limiting

The Steam login HTTP adapter requires a shared atomic limiter. This implementation uses PostgreSQL so multiple backend instances share one fixed-window counter.

- Default window: 60 seconds.
- Default threshold: 20 requests per trusted client key per window.
- Only a SHA-256 digest keyed with a mandatory server secret is stored.
- Client keys must come from trusted runtime metadata or a correctly configured reverse-proxy chain.
- Never trust arbitrary `X-Forwarded-For` or other client-supplied forwarding headers.
- Expired buckets are removed by the trusted maintenance worker using `cleanupExpiredBuckets`.

Migration 012 creates the bucket table. Configure a unique 32–512 character pepper in server secret management. The limit is a starting configuration, not a production traffic profile; tune after observing legitimate login traffic and abuse patterns.
