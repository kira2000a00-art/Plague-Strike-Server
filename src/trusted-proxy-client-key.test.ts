import assert from "node:assert/strict";
import test from "node:test";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { createTrustedProxyClientKeyResolver, parseTrustedProxyAddresses } from "./trusted-proxy-client-key.js";

function resolve(
  trusted: string[],
  peer: string,
  forwarded?: string | string[],
): string {
  const request = {
    headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded },
  } as unknown as IncomingMessage;
  const socket = { remoteAddress: peer } as Socket;
  return createTrustedProxyClientKeyResolver(trusted)(request, socket);
}

test("ignores forwarded headers from an untrusted direct peer", () => {
  assert.equal(resolve(["10.0.0.10"], "198.51.100.9", "203.0.113.99"), "198.51.100.9");
});

test("uses the nearest untrusted address from a trusted proxy chain", () => {
  assert.equal(
    resolve(["10.0.0.10", "10.0.0.11"], "10.0.0.11", "198.51.100.200, 203.0.113.7, 10.0.0.10"),
    "203.0.113.7",
  );
});

test("supports multiple X-Forwarded-For header values", () => {
  assert.equal(resolve(["10.0.0.10"], "10.0.0.10", ["203.0.113.7"]), "203.0.113.7");
});

test("fails closed when a trusted proxy omits the forwarding header", () => {
  assert.throws(() => resolve(["10.0.0.10"], "10.0.0.10"), /missing X-Forwarded-For/);
});

test("fails closed for malformed forwarding entries", () => {
  assert.throws(() => resolve(["10.0.0.10"], "10.0.0.10", "unknown"), /Invalid IP address/);
  assert.throws(() => resolve(["10.0.0.10"], "10.0.0.10", "203.0.113.7,"), /Invalid IP address/);
});

test("fails closed for overlong chains and chains containing only trusted proxies", () => {
  assert.throws(
    () => resolve(["10.0.0.10"], "10.0.0.10", Array.from({ length: 17 }, () => "10.0.0.10").join(",")),
    /chain length is invalid/,
  );
  assert.throws(() => resolve(["10.0.0.10"], "10.0.0.10", "10.0.0.10"), /no untrusted client/);
});

test("normalizes IPv6 and IPv4-mapped IPv6 addresses", () => {
  assert.deepEqual(parseTrustedProxyAddresses("2001:0db8:0:0:0:0:0:1, ::ffff:192.0.2.10"), [
    "2001:db8::1",
    "192.0.2.10",
  ]);
});

test("rejects hostnames, ports, CIDR ranges, and empty list elements", () => {
  assert.throws(() => parseTrustedProxyAddresses("proxy.internal"), /Invalid IP address/);
  assert.throws(() => parseTrustedProxyAddresses("10.0.0.1:8080"), /Invalid IP address/);
  assert.throws(() => parseTrustedProxyAddresses("10.0.0.0/24"), /Invalid IP address/);
  assert.throws(() => parseTrustedProxyAddresses("10.0.0.1,"), /empty address/);
});
