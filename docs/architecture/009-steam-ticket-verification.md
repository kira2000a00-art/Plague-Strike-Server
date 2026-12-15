# Steam Web API ticket verification

## Verified integration contract

The backend adapter `SteamTicketVerifier` calls the fixed Valve endpoint:

`https://partner.steam-api.com/ISteamUserAuth/AuthenticateUserTicket/v1/`

It supplies the server-only Publisher Web API key, the configured Steam AppID, the hex-encoded ticket returned by `ISteamUser::GetAuthTicketForWebApi`, and the same service identity string passed when creating that ticket.

Valve documents that this endpoint returns the user's 64-bit SteamID for a valid ticket and requires a Publisher Web API key; the request must be made from a secure server and never directly from a client.

## Configuration

- `publisherApiKey`: secret injected into the backend runtime, never committed or shipped to PC/mobile.
- `appId`: the actual Plague-Strike Zombie Steam AppID. The repository currently uses a test-only value in unit tests; no production AppID is asserted.
- `ticketIdentity`: stable service identity configured identically in the game client ticket request and backend verifier.
- `timeoutMs`: bounded outbound request timeout.

The adapter accepts only bounded hexadecimal ticket data, pins the Valve endpoint (no caller-supplied URL), checks the HTTP response and documented JSON result/SteamID fields, and returns the SteamID from the provider response. A provider rejection is invalid; transport/configuration failures fail closed as unavailable.

## EOS distinction

This Steam adapter does not verify EOS credentials. EOS Connect authentication must be implemented using the EOS Connect interface and the project's actual Product/Sandbox/Deployment configuration. Epic Account Services ID tokens identify Epic Account IDs; they must not be silently treated as EOS Product User IDs. Keep the EOS verifier separate and use the correct EOS identity type for the selected login flow.

## Sources

- Valve Steamworks, ISteamUserAuth / AuthenticateUserTicket: https://partner.steamgames.com/doc/webapi/ISteamUserAuth
- Valve Steamworks, User Authentication and Ownership: https://partner.steamgames.com/doc/features/auth
- Epic Online Services, Identity Provider Management: https://dev.epicgames.com/docs/epic-online-services/eos-fundamentals/identity-provider-management
- Epic Online Services, Retrieve and Validate ID Tokens: https://dev.epicgames.com/docs/epic-online-services/accounts-and-social/eos-epic-account-services/auth-interface/retrieve-and-validate-id-tokens
