import assert from "node:assert/strict";
import test from "node:test";
import { SteamOpenIdVerifier } from "./steam-openid-verifier.js";

const now = Date.parse("2026-12-25T02:00:00.000Z");
const challenge = {
  returnTo: "https://api.plague-strike-zombie.com/v1/auth/steam/openid/callback",
  realm: "https://api.plague-strike-zombie.com/",
};
const steamId = "76561198000000001";
const signed = "ns,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle";
const responseNonce = "2026-12-25T01:59:30Zunique-provider-suffix";

function assertion(overrides: Record<string, string> = {}): URLSearchParams {
  const values: Record<string, string> = {
    "openid.ns": "http://specs.openid.net/auth/2.0",
    "openid.mode": "id_res",
    "openid.op_endpoint": "https://steamcommunity.com/openid/login",
    "openid.claimed_id": `https://steamcommunity.com/openid/id/${steamId}`,
    "openid.identity": `https://steamcommunity.com/openid/id/${steamId}`,
    "openid.return_to": challenge.returnTo,
    "openid.response_nonce": responseNonce,
    "openid.assoc_handle": "steam-association-handle",
    "openid.signed": signed,
    "openid.sig": "provider-signature",
    ...overrides,
  };
  return new URLSearchParams(values);
}

function verifier(options: {
  responseBody?: string;
  nonceRecorded?: boolean;
  fetcher?: typeof fetch;
  now?: () => number;
} = {}) {
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const recorded: Array<{ nonce: string; expiresAt: Date }> = [];
  const instance = new SteamOpenIdVerifier({
    now: options.now ?? (() => now),
    nonceStore: {
      async recordResponseNonce(nonce, expiresAt) {
        recorded.push({ nonce, expiresAt });
        return options.nonceRecorded ?? true;
      },
    },
    fetcher: options.fetcher ?? (async (input, init) => {
      requests.push({ url: String(input), init });
      return new Response(options.responseBody ??
        "ns:http://specs.openid.net/auth/2.0\nis_valid:true\n", { status: 200 });
    }),
  });
  return { instance, requests, recorded };
}

test("validates the assertion with Steam and returns only the canonical SteamID", async () => {
  const { instance, requests, recorded } = verifier();
  assert.deepEqual(await instance.verify(assertion(), challenge), {
    status: "verified",
    steamId,
    responseNonce,
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, "https://steamcommunity.com/openid/login");
  assert.equal(requests[0]?.init?.method, "POST");
  const body = new URLSearchParams(String(requests[0]?.init?.body));
  assert.equal(body.get("openid.mode"), "check_authentication");
  assert.equal(body.get("openid.sig"), "provider-signature");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.nonce, responseNonce);
});

test("rejects a mismatched return_to, realm escape, or identity before contacting Steam", async () => {
  const cases = [
    assertion({ "openid.return_to": "https://evil.example/callback" }),
    assertion({ "openid.return_to": "https://api.plague-strike-zombie.com.evil.example/callback" }),
    assertion({ "openid.identity": "https://steamcommunity.com/openid/id/76561198000000002" }),
  ];
  for (const params of cases) {
    const { instance, requests } = verifier();
    assert.deepEqual(await instance.verify(params, challenge), { status: "invalid" });
    assert.equal(requests.length, 0);
  }
});

test("rejects a non-canonical Steam identity and unsigned required fields", async () => {
  const badIdentity = assertion({
    "openid.claimed_id": "https://steamcommunity.com/openid/id/not-a-steamid",
    "openid.identity": "https://steamcommunity.com/openid/id/not-a-steamid",
  });
  const unsigned = assertion({
    "openid.signed": "op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle",
  });
  for (const params of [badIdentity, unsigned]) {
    const { instance, requests } = verifier();
    assert.deepEqual(await instance.verify(params, challenge), { status: "invalid" });
    assert.equal(requests.length, 0);
  }
});

test("rejects stale and excessively future response_nonce values", async () => {
  for (const nonce of ["2026-12-25T01:00:00Zold", "2026-12-25T02:10:00Zfuture"]) {
    const { instance, requests } = verifier();
    assert.deepEqual(await instance.verify(assertion({ "openid.response_nonce": nonce }), challenge), {
      status: "invalid",
    });
    assert.equal(requests.length, 0);
  }
});

test("rejects provider signature failure and replayed nonce", async () => {
  const invalidSignature = verifier({ responseBody: "ns:http://specs.openid.net/auth/2.0\nis_valid:false\n" });
  assert.deepEqual(await invalidSignature.instance.verify(assertion(), challenge), { status: "invalid" });
  assert.equal(invalidSignature.recorded.length, 0);

  const replayed = verifier({ nonceRecorded: false });
  assert.deepEqual(await replayed.instance.verify(assertion(), challenge), { status: "invalid" });
  assert.equal(replayed.recorded.length, 1);
});

test("reports Steam transport failures as unavailable", async () => {
  const { instance } = verifier({
    fetcher: async () => { throw new Error("network unavailable"); },
  });
  assert.deepEqual(await instance.verify(assertion(), challenge), { status: "unavailable" });
});

test("rejects duplicate parameters and malformed signed lists", async () => {
  const duplicate = assertion();
  duplicate.append("openid.mode", "id_res");
  const malformedSigned = assertion({ "openid.signed": "ns,ns,claimed_id,identity,return_to,response_nonce,assoc_handle,op_endpoint" });
  for (const params of [duplicate, malformedSigned]) {
    const { instance, requests } = verifier();
    assert.deepEqual(await instance.verify(params, challenge), { status: "invalid" });
    assert.equal(requests.length, 0);
  }
});
