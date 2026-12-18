# Plague-Strike Zombie — Community VPS Agent

This directory is a standalone Go module for the owner-operated Community Dedicated Server Agent. It is separate from the official matchmaking fleet.

## Current scope

The first module implements the v1 HTTPS protocol client only:

- TLS certificate and hostname verification using Go's standard transport.
- HTTPS-only Backend origin validation.
- No cross-origin redirects.
- Bounded HTTP response bodies.
- Agent bearer authentication.
- Enrollment, heartbeat, long-poll, acknowledgement and result request/response types.
- Structured, redacted API errors.

It does **not** yet install a service, launch or stop the game server, persist credentials, or deduplicate commands. Those are separate modules and release blockers. Do not deploy this package on a VPS yet.

## Build and test

From this directory:

```sh
go test ./...
go vet ./...
go build ./...
```

No third-party Go dependencies are required by this module.
