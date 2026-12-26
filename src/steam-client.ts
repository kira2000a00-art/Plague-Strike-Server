/**
 * Plague-Strike Zombie — Steam server-list transport adapter.
 *
 * This module performs the authenticated HTTP request only. It deliberately
 * returns unknown because Valve's public GetServerList reference documents
 * request parameters but does not publish a complete JSON response schema.
 * Parse/normalize the payload only after validating a real response fixture.
 */

const STEAM_SERVER_LIST_ENDPOINT =
  "https://partner.steam-api.com/ISteamApps/GetServerList/v1/";

export interface SteamServerListRequest {
  /** Publisher Web API key. Supply from a server-side secret, never a client. */
  publisherApiKey: string;
  /** Steam master-server filter, constructed by trusted server code. */
  filter?: string;
  /** Maximum response count requested from Valve. */
  limit?: number;
  /** Abort an upstream request that does not complete within this many milliseconds. */
  timeoutMs?: number;
}

export class SteamApiError extends Error {
  readonly status: number | null;
  readonly retryable: boolean;

  constructor(message: string, status: number | null, retryable: boolean) {
    super(message);
    this.name = "SteamApiError";
    this.status = status;
    this.retryable = retryable;
  }
}

/**
 * Fetches the Steam master server list.
 *
 * The endpoint is fixed to prevent this adapter becoming an arbitrary-URL
 * proxy. Call this only from a trusted backend. Never expose the API key or
 * the raw upstream response directly to game clients.
 */
export async function fetchSteamServerList(
  request: SteamServerListRequest,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  const apiKey = request.publisherApiKey.trim();

  if (!apiKey) {
    throw new SteamApiError(
      "Steam Publisher Web API key is not configured.",
      null,
      false,
    );
  }

  if (
    request.limit !== undefined &&
    (!Number.isInteger(request.limit) || request.limit < 1)
  ) {
    throw new SteamApiError(
      "Steam server-list limit must be a positive integer.",
      null,
      false,
    );
  }

  const timeoutMs = request.timeoutMs ?? 5_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 15_000) {
    throw new SteamApiError(
      "Steam server-list timeout must be from 1000 to 15000 milliseconds.",
      null,
      false,
    );
  }

  const url = new URL(STEAM_SERVER_LIST_ENDPOINT);
  url.searchParams.set("key", apiKey);

  if (request.filter) {
    url.searchParams.set("filter", request.filter);
  }

  if (request.limit !== undefined) {
    url.searchParams.set("limit", String(request.limit));
  }

  let response: Response;

  try {
    response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new SteamApiError(
      "Could not reach the Steam Web API.",
      null,
      true,
    );
  }

  if (!response.ok) {
    const retryable = response.status === 429 || response.status >= 500;
    throw new SteamApiError(
      `Steam Web API returned HTTP ${response.status}.`,
      response.status,
      retryable,
    );
  }

  try {
    return (await response.json()) as unknown;
  } catch {
    throw new SteamApiError(
      "Steam Web API returned a response that is not valid JSON.",
      response.status,
      false,
    );
  }
}
