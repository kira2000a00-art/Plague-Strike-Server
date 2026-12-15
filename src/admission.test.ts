import assert from "node:assert/strict";
import test from "node:test";
import {
  createAdmissionService,
  type AdmissionGrantClaims,
  type AdmissionGrantVerifier,
  type AdmissionStore,
  type ConsumeGrantCommand,
  type ConsumeGrantResult,
  type GrantVerificationResult,
} from "./admission.js";

const NOW = 1_900_000_000;
const claims: AdmissionGrantClaims = {
  iss: "https://api.plaguestrike.example",
  aud: "psz-dedicated-admission",
  sub: "psz-account-1001",
  jti: "grant-unique-0001",
  iat: NOW - 10,
  nbf: NOW - 10,
  exp: NOW + 50,
  match_id: "match-2001",
  server_instance_id: "PS-10003",
  server_process_generation: 1,
  reservation_id: "reservation-3001",
  identity_provider: "steam",
  identity_subject: "76561198000000001",
  protocol_version: 1,
};
const context = {
  matchId: "match-2001",
  serverInstanceId: "PS-10003",
  serverProcessGeneration: 1,
  identity: {
    accountId: "psz-account-1001",
    provider: "steam" as const,
    providerSubject: "76561198000000001",
  },
};

class FakeVerifier implements AdmissionGrantVerifier {
  result: GrantVerificationResult = { status: "verified", payload: claims };
  async verify(): Promise<GrantVerificationResult> { return this.result; }
}

class FakeAtomicAdmissionStore implements AdmissionStore {
  readonly consumed = new Set<string>();
  readonly reservations = new Map<string, {
    accountId: string; matchId: string; serverInstanceId: string; serverProcessGeneration: number; expiresAt: number;
  }>([[claims.reservation_id, {
    accountId: claims.sub,
    matchId: claims.match_id,
    serverInstanceId: claims.server_instance_id,
    serverProcessGeneration: claims.server_process_generation,
    expiresAt: NOW + 100,
  }]]);
  unavailable = false;

  async consumeGrant(command: ConsumeGrantCommand): Promise<ConsumeGrantResult> {
    if (this.unavailable) return { status: "unavailable" };
    const reservation = this.reservations.get(command.reservationId);
    if (!reservation || reservation.accountId !== command.accountId ||
      reservation.matchId !== command.matchId ||
      reservation.serverInstanceId !== command.serverInstanceId ||
      reservation.serverProcessGeneration !== command.serverProcessGeneration) {
      return { status: "reservation_mismatch" };
    }
    if (reservation.expiresAt <= command.nowSeconds) return { status: "reservation_expired" };
    if (this.consumed.has(command.grantId)) return { status: "already_consumed" };
    // Synchronous check-and-set is atomic within this test process only.
    this.consumed.add(command.grantId);
    return { status: "consumed" };
  }
}

function setup() {
  const verifier = new FakeVerifier();
  const store = new FakeAtomicAdmissionStore();
  const service = createAdmissionService({
    verifier,
    store,
    policy: {
      issuer: claims.iss,
      audience: claims.aud,
      maxGrantLifetimeSeconds: 120,
      clockSkewSeconds: 5,
    },
    now: () => NOW,
  });
  return { verifier, store, service };
}

test("admits a valid grant once", async () => {
  const { service } = setup();
  assert.deepEqual(await service.admit("signed-token", context), {
    admitted: true, accountId: claims.sub, reservationId: claims.reservation_id,
  });
});

test("rejects replay of an already consumed grant", async () => {
  const { service } = setup();
  assert.equal((await service.admit("signed-token", context)).admitted, true);
  assert.deepEqual(await service.admit("signed-token", context), {
    admitted: false, reason: "reservation_already_used",
  });
});

test("only one concurrent attempt can consume the same grant", async () => {
  const { service } = setup();
  const results = await Promise.all([
    service.admit("signed-token", context),
    service.admit("signed-token", context),
  ]);
  assert.equal(results.filter((result) => result.admitted).length, 1);
  assert.equal(results.filter((result) => !result.admitted &&
    result.reason === "reservation_already_used").length, 1);
});

test("rejects invalid signatures", async () => {
  const { verifier, service } = setup();
  verifier.result = { status: "invalid" };
  assert.deepEqual(await service.admit("bad-token", context), {
    admitted: false, reason: "invalid_token",
  });
});

test("fails closed when verifier is unavailable", async () => {
  const { verifier, service } = setup();
  verifier.result = { status: "unavailable" };
  assert.deepEqual(await service.admit("signed-token", context), {
    admitted: false, reason: "verifier_unavailable",
  });
});

test("rejects oversized tokens before verification", async () => {
  const { verifier, service } = setup();
  let called = false;
  verifier.verify = async () => { called = true; return { status: "invalid" }; };
  const result = await service.admit("x".repeat(8193), context);
  assert.deepEqual(result, { admitted: false, reason: "invalid_token" });
  assert.equal(called, false);
});

test("rejects malformed claim payloads", async () => {
  const { verifier, service } = setup();
  verifier.result = { status: "verified", payload: { ...claims, exp: "later" } };
  assert.deepEqual(await service.admit("signed-token", context), {
    admitted: false, reason: "invalid_claims",
  });
});

test("rejects wrong issuer or audience", async () => {
  const { verifier, service } = setup();
  verifier.result = { status: "verified", payload: { ...claims, aud: "other-service" } };
  assert.deepEqual(await service.admit("signed-token", context), {
    admitted: false, reason: "wrong_issuer_or_audience",
  });
});

test("rejects expired grants", async () => {
  const { verifier, service } = setup();
  verifier.result = { status: "verified", payload: { ...claims, exp: NOW - 10 } };
  assert.deepEqual(await service.admit("signed-token", context), {
    admitted: false, reason: "expired",
  });
});

test("rejects grants with an excessive lifetime", async () => {
  const { verifier, service } = setup();
  verifier.result = { status: "verified", payload: { ...claims, exp: claims.iat + 121 } };
  assert.deepEqual(await service.admit("signed-token", context), {
    admitted: false, reason: "invalid_lifetime",
  });
});

test("rejects a provider identity mismatch", async () => {
  const { service } = setup();
  const wrongIdentity = { ...context, identity: { ...context.identity, providerSubject: "76561198000000999" } };
  assert.deepEqual(await service.admit("signed-token", wrongIdentity), {
    admitted: false, reason: "identity_mismatch",
  });
});

test("rejects a grant for another account", async () => {
  const { verifier, service } = setup();
  verifier.result = { status: "verified", payload: { ...claims, sub: "psz-account-other" } };
  assert.deepEqual(await service.admit("signed-token", context), {
    admitted: false, reason: "identity_mismatch",
  });
});

test("rejects a grant for another match", async () => {
  const { verifier, service } = setup();
  verifier.result = { status: "verified", payload: { ...claims, match_id: "match-other" } };
  assert.deepEqual(await service.admit("signed-token", context), {
    admitted: false, reason: "wrong_match",
  });
});

test("rejects a grant for a stale process generation", async () => {
  const { service } = setup();
  assert.deepEqual(await service.admit("signed-token", {
    ...context,
    serverProcessGeneration: 2,
  }), {
    admitted: false, reason: "stale_server_process",
  });
});

test("rejects a grant for another server instance", async () => {
  const { verifier, service } = setup();
  verifier.result = { status: "verified", payload: { ...claims, server_instance_id: "PS-OTHER" } };
  assert.deepEqual(await service.admit("signed-token", context), {
    admitted: false, reason: "wrong_server",
  });
});

test("fails closed when the shared admission store is unavailable", async () => {
  const { store, service } = setup();
  store.unavailable = true;
  assert.deepEqual(await service.admit("signed-token", context), {
    admitted: false, reason: "admission_store_unavailable",
  });
});

test("rejects an expired reservation", async () => {
  const { store, service } = setup();
  store.reservations.set(claims.reservation_id, {
    accountId: claims.sub, matchId: claims.match_id,
    serverInstanceId: claims.server_instance_id, serverProcessGeneration: claims.server_process_generation, expiresAt: NOW - 1,
  });
  assert.deepEqual(await service.admit("signed-token", context), {
    admitted: false, reason: "reservation_expired",
  });
});