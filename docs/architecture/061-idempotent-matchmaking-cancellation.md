# Idempotent matchmaking ticket cancellation

The authenticated cancellation endpoint is:

`POST /v1/matchmaking/tickets/current/cancel`

The request body must be JSON containing exactly one field:

```json
{ "requestId": "the-request-id-used-to-create-the-ticket" }
```

The API derives `accountId` from the authenticated session. A client cannot choose another account. The store addresses the ticket by the pair `(account_id, request_id)`; it does not select the latest ticket for an account.

## Outcomes

- `200 { "status": "cancelled" }`: the identified waiting ticket was cancelled, or the same cancellation was already committed. Retrying after a lost response is safe.
- `404 TICKET_NOT_FOUND`: no ticket with that account/request ID exists, or the ticket has expired.
- `409 TICKET_NOT_CANCELLABLE`: the identified ticket has already been matched and cannot be cancelled.

A repeated cancellation for an old request ID never cancels a newer ticket created by the same account.

## Validation

The endpoint retains authenticated-session identity, CSRF checks for cookie sessions, Origin validation, and the matchmaking rate limit. The body is size-limited and rejects unknown fields and malformed request IDs.

The PostgreSQL integration test simulates loss of the application acknowledgement after the COMMIT query has completed successfully. It verifies that retry returns the committed outcome. This is not a raw TCP-disconnect test; network-level fault injection remains separate validation work.
