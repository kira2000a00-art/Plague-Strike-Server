# 047 — Mobile platform identities in player admission

## Problem

Apple/Google login already creates or resolves a canonical PSZ account and stores the verified provider subject in account_platform_identities. The previous player-facing admission route nevertheless required a linked Steam identity. A player who authenticated only with Apple or Google could obtain a PSZ session but could not receive a match admission grant.

## Contract

- The PSZ account ID is always taken from the authenticated PSZ session.
- The client sends only the game build ID and admission protocol version. It cannot choose an account, provider, provider subject, match, allocation or server.
- The backend reads an already-linked platform identity from account_platform_identities; it never creates or links an identity during admission.
- Identity lookup preference is deterministic: Steam, Apple, Google, then EOS. The first valid linked subject is embedded in the signed grant.
- A SteamID64 is not required for Apple-only or Google-only accounts. Their verified Apple/Google subject is used as the grant's platform identity, while the canonical PSZ account ID remains the grant subject and allocation owner.
- The existing ES256 grant schema and Dedicated Server redemption path already accept steam, eos, apple and google; the server validates the signed grant and consumes the reservation bound to the canonical PSZ account.
- The route still requires a current trusted allocation for the same account and exact client build, and retains existing session, CSRF/Origin, rate-limit, server-generation and one-time redemption checks.

## Scope and limits

- This change does not add a SteamID to Apple/Google accounts and does not make Apple/Google identities usable as Steam Inventory or Steam Community Market identities.
- It does not implement player inventory, item grants, item migration/minting, Steam Inventory Service or Community Market integration.
- It does not change the private service-to-service Steam/EOS proof resolver. That resolver remains restricted to the provider verifiers explicitly implemented for it.
- Account linking still requires the existing verified, session-bound linking flow. No automatic account merge or email-based account matching is introduced.
- CI tests cover provider lookup and grant issuance logic. Real Apple/Google mobile builds, UE 5.8 clients, Linux Dedicated Server redemption and live match joins remain untested until platform builds and runtime infrastructure exist.
