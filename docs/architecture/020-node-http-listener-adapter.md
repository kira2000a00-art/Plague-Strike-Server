# 020 — Node.js HTTP listener adapter

`createNodeApiServer` mounts the Fetch API application on Node.js `node:http`.

- Requires a fixed external HTTPS `publicOrigin`; it never trusts the request Host or forwarded-proto header to construct the URL.
- TLS termination belongs to the hosting platform or reverse proxy.
- A mandatory `getTrustedClientKey` callback receives the incoming request and socket. It must implement the exact trusted-proxy policy for the deployment.
- The adapter overwrites `x-psz-runtime-client-key` with the callback result. PostgreSQL rate-limiters can read this internal header; never configure them to trust a client-supplied forwarding header.
- Request body limit defaults to 64 KiB (configurable 1 KiB–1 MiB). Individual route handlers apply stricter JSON limits.
- Header size, request timeout, headers timeout, keep-alive and header count are bounded.

This is a listener factory, not a production deployment. The caller still must configure TLS, bind/listen, PostgreSQL, secrets, migrations, provider credentials, monitoring and graceful shutdown.
