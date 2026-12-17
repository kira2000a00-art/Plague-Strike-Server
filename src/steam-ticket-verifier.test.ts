import assert from "node:assert/strict";
import test from "node:test";
import { SteamTicketVerifier } from "./steam-ticket-verifier.js";

const config = {
  publisherApiKey: "test-publisher-api-key-at-least-20",
  appId: 123456,
  ticketIdentity: "psz-backend-auth",
};

function response(body: unknown, ok = true): Response {
  return new Response(JSON.stringify(body), { status: ok ? 200 : 503 });
}

test("verifies Steam tickets through the fixed publisher endpoint and returns only verified SteamID", async () => {
  let requestedUrl: URL | undefined;
  let redirectMode = "";
  const verifier = new SteamTicketVerifier({
    ...config,
    fetcher: async (input, init) => {
      requestedUrl = new URL(String(input));
      redirectMode = init?.redirect ?? "";
      return response({ response: { params: { result: "OK", steamid: "76561198000000001" } } });
    },
  });
  assert.deepEqual(await verifier.verifyProof("a1b2c3d4"), {
    status: "verified",
    providerSubject: "76561198000000001",
  });
  assert.equal(requestedUrl?.origin, "https://partner.steam-api.com");
  assert.equal(requestedUrl?.pathname, "/ISteamUserAuth/AuthenticateUserTicket/v1/");
  assert.equal(requestedUrl?.searchParams.get("appid"), "123456");
  assert.equal(requestedUrl?.searchParams.get("identity"), "psz-backend-auth");
  assert.equal(requestedUrl?.searchParams.get("ticket"), "a1b2c3d4");
  assert.equal(requestedUrl?.searchParams.get("key"), config.publisherApiKey);
  assert.equal(redirectMode, "error");
});

test("uses a per-challenge Steam ticket identity when linking an account", async () => {
  let requestedUrl: URL | undefined;
  const verifier = new SteamTicketVerifier({
    ...config,
    fetcher: async (input) => {
      requestedUrl = new URL(String(input));
      return response({ response: { params: { result: "OK", steamid: "76561198000000002" } } });
    },
  });
  const result = await verifier.verifyProof("a1b2c3d4", {
    ticketIdentity: "psz-link-123e4567-e89b-42d3-a456-426614174000",
  });
  assert.deepEqual(result, { status: "verified", providerSubject: "76561198000000002" });
  assert.equal(
    requestedUrl?.searchParams.get("identity"),
    "psz-link-123e4567-e89b-42d3-a456-426614174000",
  );
});

test("rejects malformed per-challenge Steam ticket identities", async () => {
  let called = false;
  const verifier = new SteamTicketVerifier({
    ...config,
    fetcher: async () => { called = true; return response({}); },
  });
  assert.deepEqual(await verifier.verifyProof("a1b2", { ticketIdentity: "bad identity" }), {
    status: "invalid",
  });
  assert.equal(called, false);
});

test("rejects malformed Steam ticket input without making a network request", async () => {
  let called = false;
  const verifier = new SteamTicketVerifier({
    ...config,
    fetcher: async () => { called = true; return response({}); },
  });
  assert.deepEqual(await verifier.verifyProof("not-hex"), { status: "invalid" });
  assert.equal(called, false);
});

test("treats a provider rejection as invalid and transport errors as unavailable", async () => {
  const rejected = new SteamTicketVerifier({
    ...config,
    fetcher: async () => response({ response: { params: { result: "Invalid" } } }),
  });
  assert.deepEqual(await rejected.verifyProof("a1b2"), { status: "invalid" });

  const unavailable = new SteamTicketVerifier({
    ...config,
    fetcher: async () => { throw new Error("network failure"); },
  });
  assert.deepEqual(await unavailable.verifyProof("a1b2"), { status: "unavailable" });
});

test("fails closed for malformed provider responses and non-success HTTP status", async () => {
  const malformed = new SteamTicketVerifier({
    ...config,
    fetcher: async () => new Response("not-json", { status: 200 }),
  });
  assert.deepEqual(await malformed.verifyProof("a1b2"), { status: "unavailable" });

  const httpError = new SteamTicketVerifier({
    ...config,
    fetcher: async () => response({}, false),
  });
  assert.deepEqual(await httpError.verifyProof("a1b2"), { status: "unavailable" });
});

test("rejects invalid configuration", () => {
  assert.throws(() => new SteamTicketVerifier({ ...config, appId: 0 }));
  assert.throws(() => new SteamTicketVerifier({ ...config, ticketIdentity: "" }));
});
