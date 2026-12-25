const STEAM_OPENID_ENDPOINT = "https://steamcommunity.com/openid/login";
const OPENID_NS = "http://specs.openid.net/auth/2.0";
const STEAM_ID_PATTERN = /^7656119\\d{10}$/;
const REQUIRED_SIGNED_FIELDS = [
  "ns",
  "op_endpoint",
  "claimed_id",
  "identity",
  "return_to",
  "response_nonce",
  "assoc_handle",
] as const;

export interface SteamOpenIdChallengeBinding {
  returnTo: string;
  realm: string;
}

export type SteamOpenIdVerificationResult =
  | { status: "verified"; steamId: string; responseNonce: string }
  | { status: "invalid" }
  | { status: "unavailable" };

export interface SteamOpenIdNonceStore {
  recordResponseNonce(responseNonce: string, expiresAt: Date): Promise<boolean>;
}

export interface SteamOpenIdVerifierOptions {
  nonceStore: SteamOpenIdNonceStore;
  fetcher?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  maxPastAgeMs?: number;
  maxFutureSkewMs?: number;
}

function isExactHttpsUrl(value: string, expected: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.href === expected &&
      !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function extractSingleValue(params: URLSearchParams, key: string): string | null {
  const values = params.getAll(key);
  return values.length === 1 ? values[0] ?? null : null;
}

function isWithinRealm(returnTo: string, realm: string): boolean {
  try {
    const target = new URL(returnTo);
    const base = new URL(realm);
    return base.protocol === "https:" && target.protocol === "https:" &&
      target.origin === base.origin && (target.pathname === base.pathname || target.pathname.startsWith(base.pathname.endsWith("/") ? base.pathname : `${base.pathname}/`)) &&
      !base.username && !base.password && !base.search && !base.hash;
  } catch {
    return false;
  }
}

function parseNonce(value: string, now: number, maxPastAgeMs: number, maxFutureSkewMs: number): Date | null {
  // OpenID 2.0 nonce begins with an RFC 3339 UTC timestamp and has a unique suffix.
  const match = /^(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z)(.+)$/.exec(value);
  if (!match || value.length > 255) return null;
  const timestamp = Date.parse(match[1] ?? "");
  if (!Number.isFinite(timestamp)) return null;
  const canonical = new Date(timestamp).toISOString().replace(".000Z", "Z");
  if (canonical !== match[1]) return null;
  if (timestamp < now - maxPastAgeMs || timestamp > now + maxFutureSkewMs) return null;
  return new Date(timestamp + maxPastAgeMs);
}

function parseCheckAuthenticationResponse(body: string): boolean {
  if (body.length > 16 * 1024) return false;
  const fields = new Map<string, string>();
  for (const line of body.split(/\\r?\\n/)) {
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator <= 0) return false;
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (fields.has(key)) return false;
    fields.set(key, value);
  }
  return fields.get("ns") === OPENID_NS && fields.get("is_valid") === "true";
}

/**
 * Verifies a Steam OpenID 2.0 assertion with Steam's direct check_authentication
 * endpoint. The caller must supply the exact return_to/realm stored with the
 * one-time browser challenge. No Steam identity is trusted before provider
 * verification succeeds.
 */
export class SteamOpenIdVerifier {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly maxPastAgeMs: number;
  private readonly maxFutureSkewMs: number;

  constructor(private readonly options: SteamOpenIdVerifierOptions) {
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.maxPastAgeMs = options.maxPastAgeMs ?? 10 * 60_000;
    this.maxFutureSkewMs = options.maxFutureSkewMs ?? 2 * 60_000;
    if (!options.nonceStore ||
        !Number.isInteger(this.timeoutMs) || this.timeoutMs < 100 || this.timeoutMs > 30_000 ||
        !Number.isInteger(this.maxPastAgeMs) || this.maxPastAgeMs < 1_000 ||
        !Number.isInteger(this.maxFutureSkewMs) || this.maxFutureSkewMs < 0) {
      throw new TypeError("Invalid Steam OpenID verifier configuration.");
    }
  }

  async verify(
    params: URLSearchParams,
    challenge: SteamOpenIdChallengeBinding,
  ): Promise<SteamOpenIdVerificationResult> {
    if (!(params instanceof URLSearchParams) ||
        typeof challenge?.returnTo !== "string" || typeof challenge.realm !== "string" ||
        params.toString().length > 12 * 1024) return { status: "invalid" };

    const keys = [...params.keys()];
    if (keys.length > 64 || new Set(keys).size !== keys.length ||
        keys.some(key => !key.startsWith("openid."))) return { status: "invalid" };

    const get = (name: string) => extractSingleValue(params, `openid.${name}`);
    const ns = get("ns");
    const mode = get("mode");
    const endpoint = get("op_endpoint");
    const claimedId = get("claimed_id");
    const identity = get("identity");
    const returnTo = get("return_to");
    const realm = challenge.realm;
    const responseNonce = get("response_nonce");
    const assocHandle = get("assoc_handle");
    const signed = get("signed");
    const signature = get("sig");

    if (ns !== OPENID_NS || mode !== "id_res" ||
        endpoint !== STEAM_OPENID_ENDPOINT ||
        !returnTo || returnTo !== challenge.returnTo ||
        !isExactHttpsUrl(returnTo, challenge.returnTo) ||
        !isWithinRealm(returnTo, realm) ||
        !claimedId || claimedId !== identity ||
        !responseNonce || !assocHandle || assocHandle.length > 512 ||
        !signature || signature.length > 1024 ||
        !signed) return { status: "invalid" };

    const steamMatch = /^https:\\/\\/steamcommunity\\.com\\/openid\\/id\\/(7656119\\d{10})$/.exec(claimedId);
    const steamId = steamMatch?.[1];
    if (!steamId || !STEAM_ID_PATTERN.test(steamId)) return { status: "invalid" };

    const signedFields = signed.split(",");
    if (new Set(signedFields).size !== signedFields.length ||
        REQUIRED_SIGNED_FIELDS.some(field => !signedFields.includes(field)) ||
        signedFields.some(field => !/^[a-z0-9_]+$/.test(field))) {
      return { status: "invalid" };
    }

    const nonceExpiry = parseNonce(responseNonce, this.now(), this.maxPastAgeMs, this.maxFutureSkewMs);
    if (!nonceExpiry) return { status: "invalid" };

    const verificationBody = new URLSearchParams();
    for (const [key, value] of params) verificationBody.append(key, value);
    verificationBody.set("openid.mode", "check_authentication");

    let providerResponse: Response;
    try {
      providerResponse = await this.fetcher(STEAM_OPENID_ENDPOINT, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "text/plain",
        },
        body: verificationBody.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return { status: "unavailable" };
    }

    if (!providerResponse.ok) return { status: "unavailable" };
    let responseText: string;
    try {
      responseText = await providerResponse.text();
    } catch {
      return { status: "unavailable" };
    }
    if (!parseCheckAuthenticationResponse(responseText)) {
      return responseText.length > 0 && responseText.length <= 16 * 1024
        ? { status: "invalid" }
        : { status: "unavailable" };
    }

    try {
      const recorded = await this.options.nonceStore.recordResponseNonce(responseNonce, nonceExpiry);
      if (!recorded) return { status: "invalid" };
    } catch {
      return { status: "unavailable" };
    }
    return { status: "verified", steamId, responseNonce };
  }
}
