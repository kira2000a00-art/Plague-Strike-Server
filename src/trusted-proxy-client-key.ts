import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

function normalizeIpAddress(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim() || isIP(value) === 0) {
    throw new TypeError("Invalid IP address.");
  }

  const mappedIpv4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  if (mappedIpv4 && isIP(mappedIpv4[1]!) === 4) return mappedIpv4[1]!;
  if (isIP(value) === 4) return value;

  const hostname = new URL(`http://[${value}]/`).hostname;
  return hostname.slice(1, -1).toLowerCase();
}

/** Parse a comma-separated list of exact proxy IPs. CIDR ranges are intentionally unsupported. */
export function parseTrustedProxyAddresses(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  const addresses = value.split(",").map(item => item.trim());
  if (addresses.some(item => item.length === 0)) {
    throw new TypeError("TRUSTED_PROXY_IPS contains an empty address.");
  }
  return [...new Set(addresses.map(normalizeIpAddress))];
}

/**
 * Resolve a client address without trusting forwarding headers from arbitrary peers.
 * X-Forwarded-For is considered only when the TCP peer is an exact configured proxy IP.
 * The chain is walked right-to-left, skipping trusted proxies and selecting the first
 * untrusted hop. Malformed or overlong chains fail closed.
 */
export function createTrustedProxyClientKeyResolver(trustedProxyAddresses: readonly string[]) {
  const trusted = new Set(trustedProxyAddresses.map(normalizeIpAddress));

  return (request: IncomingMessage, socket: Socket): string => {
    const peerAddress = normalizeIpAddress(socket.remoteAddress ?? "");
    if (!trusted.has(peerAddress)) return peerAddress;

    const rawForwarded = request.headers["x-forwarded-for"];
    if (rawForwarded === undefined) {
      throw new Error("Trusted proxy request is missing X-Forwarded-For.");
    }
    const forwarded = Array.isArray(rawForwarded) ? rawForwarded.join(",") : rawForwarded;
    const entries = forwarded.split(",");
    if (entries.length === 0 || entries.length > 16) {
      throw new Error("X-Forwarded-For chain length is invalid.");
    }

    const chain = entries.map(entry => normalizeIpAddress(entry.trim()));
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      const hop = chain[index]!;
      if (!trusted.has(hop)) return hop;
    }
    throw new Error("X-Forwarded-For contains no untrusted client address.");
  };
}
