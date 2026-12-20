import assert from "node:assert/strict";
import test from "node:test";
import { createReservationIssueHttpHandler } from "./reservation-issue-http-handler.js";
import type { ReservationIssueGatewayRequest } from "./reservation-issue-gateway.js";

const issued = {
  status: "issued" as const,
  reservationId: "reservation-1",
  token: "signed-admission-token",
  expiresAtSeconds: 1_800_000_060,
};
const authHeaders = {
  "content-type": "application/json",
  "x-psz-service-key-id": "matchmaker-v1",
  "x-psz-service-timestamp": "1800000000",
  "x-psz-service-nonce": "nonce-value-12345678901234567890",
  "x-psz-service-signature": "a".repeat(64),
};

test("private HTTP adapter forwards exact method, path, raw body and service auth headers", async () => {
  let captured: unknown;
  const handler = createReservationIssueHttpHandler({
    gateway: {
      async issue(input: ReservationIssueGatewayRequest) {
        captured = input;
        return issued;
      },
    } as never,
  });
  const body = '{"provider":"steam","platformProof":"aabbcc"}';
  const response = await handler(new Request(
    "https://api.example/internal/reservations?version=1",
    { method: "POST", headers: authHeaders, body },
  ));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    reservationId: issued.reservationId,
    token: issued.token,
    expiresAtSeconds: issued.expiresAtSeconds,
  });
  assert.deepEqual(captured, {
    method: "POST",
    path: "/internal/reservations?version=1",
    body: new TextEncoder().encode(body),
    headers: {
      keyId: authHeaders["x-psz-service-key-id"],
      timestamp: authHeaders["x-psz-service-timestamp"],
      nonce: authHeaders["x-psz-service-nonce"],
      signature: authHeaders["x-psz-service-signature"],
    },
  });
});

test("private HTTP adapter rejects browser origins, wrong methods and non-JSON bodies", async () => {
  const handler = createReservationIssueHttpHandler({
    gateway: { async issue() { throw new Error("must not run"); } } as never,
  });
  const base = "https://api.example/internal/reservations";
  assert.equal((await handler(new Request(base, { method: "GET" }))).status, 405);
  assert.equal((await handler(new Request(base, {
    method: "POST", headers: { ...authHeaders, origin: "https://game.example" }, body: "{}",
  }))).status, 403);
  assert.equal((await handler(new Request(base, {
    method: "POST", headers: { ...authHeaders, "content-type": "text/plain" }, body: "{}",
  }))).status, 415);
});

test("private HTTP adapter rejects missing authentication and oversized request bodies", async () => {
  const handler = createReservationIssueHttpHandler({
    gateway: { async issue() { throw new Error("must not run"); } } as never,
  });
  const url = "https://api.example/internal/reservations";
  assert.equal((await handler(new Request(url, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  }))).status, 401);
  assert.equal((await handler(new Request(url, {
    method: "POST", headers: authHeaders, body: "x".repeat(16 * 1024 + 1),
  }))).status, 400);
});

test("private HTTP adapter maps gateway rejection and conflict to generic responses", async () => {
  const rejected = createReservationIssueHttpHandler({
    gateway: { async issue() { return { status: "rejected", reason: "unavailable" }; } } as never,
  });
  const conflict = createReservationIssueHttpHandler({
    gateway: { async issue() { return { status: "allocation_request_conflict" }; } } as never,
  });
  const request = () => new Request("https://api.example/internal/reservations", {
    method: "POST", headers: authHeaders, body: "{}",
  });
  assert.deepEqual(await (await rejected(request())).json(), {
    error: "RESERVATION_ISSUANCE_UNAVAILABLE",
  });
  assert.equal((await conflict(request())).status, 409);
});

test("private HTTP adapter enforces the body limit while streaming, without buffering the full request", async () => {
  let cancelled = false;
  let chunksSent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksSent += 1;
      controller.enqueue(new Uint8Array(chunksSent === 1 ? 12 * 1024 : 8 * 1024));
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const handler = createReservationIssueHttpHandler({
    gateway: { async issue() { throw new Error("must not run"); } } as never,
  });
  const request = new Request("https://api.example/internal/reservations", {
    method: "POST",
    headers: authHeaders,
    body: stream,
    duplex: "half",
  } as RequestInit);
  assert.equal((await handler(request)).status, 400);
  assert.equal(cancelled, true);
});

test("private HTTP adapter accepts a valid numeric Content-Length", async () => {
  const handler = createReservationIssueHttpHandler({
    gateway: { async issue() { return issued; } } as never,
  });
  const response = await handler(new Request("https://api.example/internal/reservations", {
    method: "POST",
    headers: { ...authHeaders, "content-length": "2" },
    body: "{}",
  }));
  assert.equal(response.status, 200);
});
