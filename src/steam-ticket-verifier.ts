import type { PlatformIdentityVerifier, PlatformProofResult } from "./trusted-reservation-command.js";

interface SteamAuthenticateUserTicketResponse {
  response?: {
    params?: {
      result?: unknown;
      steamid?: unknown;
    };
  };
}

export interface SteamTicketVerifierConfig {
  publisherApiKey: string;
  appId: number;
  ticketIdentity: string;
  timeoutMs?: number;
  fetcher?: typeof fetch;
}

/**
 * Server-only Steam Web API verifier. Never place publisherApiKey in a client.
 * The endpoint is fixed to avoid turning this adapter into an SSRF primitive.
 */
export class SteamTicketVerifier implements PlatformIdentityVerifier {
  readonly provider = "steam" as const;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly config: SteamTicketVerifierConfig) {
    if (typeof config.publisherApiKey !== "string" || config.publisherApiKey.length < 20) {
      throw new TypeError("A Steam Publisher Web API key is required.");
    }
    if (!Number.isSafeInteger(config.appId) || config.appId < 1 || config.appId > 0xffffffff) {
      throw new TypeError("A valid Steam AppID is required.");
    }
    if (typeof config.ticketIdentity !== "string" ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(config.ticketIdentity)) {
      throw new TypeError("A stable Steam Web API ticket identity is required.");
    }
    this.timeoutMs = config.timeoutMs ?? 5000;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1000 || this.timeoutMs > 15000) {
      throw new TypeError("timeoutMs must be from 1000 to 15000.");
    }
    this.fetcher = config.fetcher ?? fetch;
  }

  async verifyProof(ticketHex: string, context?: { ticketIdentity?: string }): Promise<PlatformProofResult> {
    if (typeof ticketHex !== "string" || ticketHex.length < 2 ||
        ticketHex.length > 5120 || ticketHex.length % 2 !== 0 ||
        !/^[a-fA-F0-9]+$/.test(ticketHex)) {
      return { status: "invalid" };
    }

    const ticketIdentity = context?.ticketIdentity ?? this.config.ticketIdentity;
    if (typeof ticketIdentity !== "string" ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(ticketIdentity)) {
      return { status: "invalid" };
    }

    const url = new URL("https://partner.steam-api.com/ISteamUserAuth/AuthenticateUserTicket/v1/");
    url.searchParams.set("key", this.config.publisherApiKey);
    url.searchParams.set("appid", String(this.config.appId));
    url.searchParams.set("ticket", ticketHex);
    url.searchParams.set("identity", ticketIdentity);

    try {
      const response = await this.fetcher(url, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) return { status: "unavailable" };
      const raw = await response.text();
      if (raw.length === 0 || raw.length > 32 * 1024) return { status: "unavailable" };

      let payload: SteamAuthenticateUserTicketResponse;
      try {
        payload = JSON.parse(raw) as SteamAuthenticateUserTicketResponse;
      } catch {
        return { status: "unavailable" };
      }

      const params = payload.response?.params;
      if (params?.result !== "OK") return { status: "invalid" };
      if (typeof params.steamid !== "string" || !/^\d{17}$/.test(params.steamid)) {
        return { status: "unavailable" };
      }
      return { status: "verified", providerSubject: params.steamid };
    } catch {
      return { status: "unavailable" };
    }
  }
}
