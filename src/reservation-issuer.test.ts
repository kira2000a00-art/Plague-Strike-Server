import assert from "node:assert/strict";
import test from "node:test";
import { createReservationIssuer } from "./reservation-issuer.js";
import type { AdmissionGrantClaims } from "./admission.js";
import type { CreateReservationCommand, CreateReservationResult, ReservationCreationStore } from "./postgres-admission-store.js";
import type { ReservationTokenProtector } from "./reservation-token-protector.js";

const identity = { accountId: "psz-account-1", provider: "steam" as const, providerSubject: "76561198000000001" };
const allocation = { allocationRequestId: "alloc-1", matchId: "match-1", serverInstanceId: "PS-10001", serverProcessGeneration: 1 };

class FakeStore implements ReservationCreationStore {
  records = new Map<string, { fingerprint: string; reservationId: string; protectedToken: string; expiresAtSeconds: number }>();
  async recoverExistingReservation(
    command: CreateReservationCommand,
    fingerprint: string,
  ): Promise<CreateReservationResult | { status: "not_found" }> {
    const existing = this.records.get(command.allocationRequestId);
    if (!existing) return { status: "not_found" };
    if (existing.fingerprint !== fingerprint || existing.expiresAtSeconds <= 1_900_000_000) {
      return { status: "allocation_request_conflict" };
    }
    return {
      status: "reused",
      reservationId: existing.reservationId,
      protectedGrantToken: existing.protectedToken,
      expiresAtSeconds: existing.expiresAtSeconds,
    };
  }

  async createOrGetReservation(
    command: CreateReservationCommand,
    fingerprint: string,
    protectedGrantToken: string,
  ): Promise<CreateReservationResult> {
    const existing = this.records.get(command.allocationRequestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint || existing.expiresAtSeconds <= 1_900_000_000) {
        return { status: "allocation_request_conflict" };
      }
      return {
        status: "reused",
        reservationId: existing.reservationId,
        protectedGrantToken: existing.protectedToken,
        expiresAtSeconds: existing.expiresAtSeconds,
      };
    }
    this.records.set(command.allocationRequestId, {
      fingerprint,
      reservationId: command.reservationId,
      protectedToken: protectedGrantToken,
      expiresAtSeconds: command.expiresAtSeconds,
    });
    return { status: "created" };
  }
}

const tokenProtector: ReservationTokenProtector = {
  async seal(token, context) { return Buffer.from(context + "\\n" + token).toString("base64url"); },
  async open(value, context) {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    const prefix = context + "\\n";
    if (!decoded.startsWith(prefix)) throw new Error("authentication failed");
    return decoded.slice(prefix.length);
  },
};

function createService(store: FakeStore, sign: (claims: AdmissionGrantClaims) => Promise<string>, createId?: () => string) {
  return createReservationIssuer({
    store, signer: { sign }, tokenProtector,
    issuer: "https://api.plaguestrike.example", audience: "psz-dedicated-admission",
    grantLifetimeSeconds: 90, protocolVersion: 1, now: () => 1_900_000_000,
    createId: createId ?? (() => { let n = 0; return () => "generated-" + (++n); })(),
  });
}

test("issues a signed grant bound to the trusted allocation and persists matching reservation", async () => {
  const store = new FakeStore();
  let signed: AdmissionGrantClaims | undefined;
  const service = createService(store, async claims => { signed = claims; return "signed.jwt"; });
  const result = await service.issue(identity, allocation);
  assert.equal(result.status, "issued");
  if (result.status !== "issued") return;
  assert.equal(result.token, "signed.jwt");
  assert.equal(signed?.sub, identity.accountId);
  assert.equal(signed?.match_id, allocation.matchId);
  assert.equal(signed?.server_instance_id, allocation.serverInstanceId);
  assert.equal(signed?.reservation_id, result.reservationId);
  const record = store.records.get(allocation.allocationRequestId);
  assert.equal(record?.reservationId, result.reservationId);
  assert.notEqual(record?.protectedToken, result.token);
});

test("a retry after response loss returns the exact original grant and reservation", async () => {
  const store = new FakeStore();
  let signatures = 0;
  const service = createService(store, async () => "signed.jwt." + (++signatures));
  const first = await service.issue(identity, allocation);
  const retry = await service.issue(identity, allocation);
  assert.equal(first.status, "issued");
  assert.equal(retry.status, "issued");
  if (first.status !== "issued" || retry.status !== "issued") return;
  assert.equal(retry.reservationId, first.reservationId);
  assert.equal(retry.token, first.token);
  assert.equal(retry.expiresAtSeconds, first.expiresAtSeconds);
  assert.equal(signatures, 1, "a persisted grant must be recovered without invoking the signer again");
});

test("a persisted grant is recovered when the signer becomes unavailable", async () => {
  const store = new FakeStore();
  let signatures = 0;
  const service = createService(store, async () => {
    signatures += 1;
    if (signatures > 1) throw new Error("signer unavailable");
    return "original.signed.jwt";
  });
  const first = await service.issue(identity, allocation);
  assert.equal(first.status, "issued");
  const retry = await service.issue(identity, allocation);
  assert.equal(retry.status, "issued");
  if (first.status !== "issued" || retry.status !== "issued") return;
  assert.equal(retry.token, first.token);
  assert.equal(retry.reservationId, first.reservationId);
  assert.equal(signatures, 1);
});

test("the same allocation request with a different verified identity conflicts", async () => {
  const store = new FakeStore();
  const service = createService(store, async () => "signed.jwt");
  assert.equal((await service.issue(identity, allocation)).status, "issued");
  assert.deepEqual(await service.issue(
    { ...identity, providerSubject: "76561198000000002" },
    allocation,
  ), { status: "allocation_request_conflict" });
});

test("signing failure creates no reservation", async () => {
  const store = new FakeStore();
  const service = createService(store, async () => { throw new Error("signer unavailable"); });
  await assert.rejects(() => service.issue(identity, allocation));
  assert.equal(store.records.size, 0);
});

test("rejects malformed allocation identifiers", async () => {
  const store = new FakeStore();
  const service = createService(store, async () => "token");
  await assert.rejects(() => service.issue(identity, { ...allocation, serverInstanceId: " " }));
  assert.equal(store.records.size, 0);
});
