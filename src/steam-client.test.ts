import assert from "node:assert/strict";
import test from "node:test";
import { fetchSteamServerList, SteamApiError } from "./steam-client.js";

test("requests the fixed Steam endpoint with server-side credentials", async () => {
  let requestedUrl = "";
  let requestedMethod = "";
  let acceptHeader = "";
  let redirectMode = "";
  let hasAbortSignal = false;

  const payload = { response: { servers: [] } };
  const result = await fetchSteamServerList(
    { publisherApiKey: "  test-secret  ", filter: "\\appid\\12345", limit: 25 },
    async (input, init) => {
      requestedUrl = String(input);
      requestedMethod = init?.method ?? "";
      acceptHeader = new Headers(init?.headers).get("accept") ?? "";
      redirectMode = init?.redirect ?? "";
      hasAbortSignal = init?.signal instanceof AbortSignal;
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  );

  const url = new URL(requestedUrl);
  assert.equal(url.origin, "https://partner.steam-api.com");
  assert.equal(url.pathname, "/ISteamApps/GetServerList/v1/");
  assert.equal(url.searchParams.get("key"), "test-secret");
  assert.equal(url.searchParams.get("filter"), "\\appid\\12345");
  assert.equal(url.searchParams.get("limit"), "25");
  assert.equal(requestedMethod, "GET");
  assert.equal(acceptHeader, "application/json");
  assert.equal(redirectMode, "error");
  assert.equal(hasAbortSignal, true);
  assert.deepEqual(result, payload);
});

test("omits optional filter and limit when not supplied", async () => {
  let requestedUrl = "";

  await fetchSteamServerList(
    { publisherApiKey: "test-secret" },
    async (input) => {
      requestedUrl = String(input);
      return Response.json({ ok: true });
    },
  );

  const url = new URL(requestedUrl);
  assert.equal(url.searchParams.has("filter"), false);
  assert.equal(url.searchParams.has("limit"), false);
});

test("rejects a missing publisher API key without making a request", async () => {
  let called = false;

  await assert.rejects(
    fetchSteamServerList({ publisherApiKey: "   " }, async () => {
      called = true;
      return Response.json({});
    }),
    (error: unknown) => {
      assert.ok(error instanceof SteamApiError);
      assert.equal(error.status, null);
      assert.equal(error.retryable, false);
      return true;
    },
  );

  assert.equal(called, false);
});

test("rejects invalid upstream timeouts without making a request", async () => {
  let called = false;
  await assert.rejects(
    fetchSteamServerList(
      { publisherApiKey: "test-secret", timeoutMs: 30_000 },
      async () => {
        called = true;
        return Response.json({});
      },
    ),
    (error: unknown) => error instanceof SteamApiError && !error.retryable,
  );
  assert.equal(called, false);
});

test("rejects invalid limits without making a request", async () => {
  let called = false;

  await assert.rejects(
    fetchSteamServerList(
      { publisherApiKey: "test-secret", limit: 0 },
      async () => {
        called = true;
        return Response.json({});
      },
    ),
    (error: unknown) => error instanceof SteamApiError && !error.retryable,
  );

  assert.equal(called, false);
});

test("marks network failures as retryable", async () => {
  await assert.rejects(
    fetchSteamServerList(
      { publisherApiKey: "test-secret" },
      async () => {
        throw new Error("simulated network failure");
      },
    ),
    (error: unknown) => {
      assert.ok(error instanceof SteamApiError);
      assert.equal(error.status, null);
      assert.equal(error.retryable, true);
      return true;
    },
  );
});

test("marks rate limits and server errors as retryable", async () => {
  for (const status of [429, 500, 503]) {
    await assert.rejects(
      fetchSteamServerList(
        { publisherApiKey: "test-secret" },
        async () => new Response("upstream error", { status }),
      ),
      (error: unknown) => {
        assert.ok(error instanceof SteamApiError);
        assert.equal(error.status, status);
        assert.equal(error.retryable, true);
        return true;
      },
    );
  }
});

test("does not mark ordinary client errors as retryable", async () => {
  await assert.rejects(
    fetchSteamServerList(
      { publisherApiKey: "test-secret" },
      async () => new Response("forbidden", { status: 403 }),
    ),
    (error: unknown) => {
      assert.ok(error instanceof SteamApiError);
      assert.equal(error.status, 403);
      assert.equal(error.retryable, false);
      return true;
    },
  );
});

test("rejects a successful HTTP response containing invalid JSON", async () => {
  await assert.rejects(
    fetchSteamServerList(
      { publisherApiKey: "test-secret" },
      async () => new Response("{ invalid json", { status: 200 }),
    ),
    (error: unknown) => {
      assert.ok(error instanceof SteamApiError);
      assert.equal(error.status, 200);
      assert.equal(error.retryable, false);
      return true;
    },
  );
});
