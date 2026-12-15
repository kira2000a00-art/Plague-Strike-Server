import assert from "node:assert/strict";
import test from "node:test";
import { createReservationIssuer } from "./reservation-issuer.js";
import type { AdmissionGrantClaims } from "./admission.js";
import type { CreateReservationCommand, ReservationCreationStore } from "./postgres-admission-store.js";

const identity = { accountId: "psz-account-1", provider: "steam" as const, providerSubject: "76561198000000001" };
const allocation = { allocationRequestId: "alloc-1", matchId: "match-1", serverInstanceId: "PS-10001" };

class FakeStore implements ReservationCreationStore {
  commands: CreateReservationCommand[] = [];
  conflict = false;
  async createReservation(command: CreateReservationCommand) {
    this.commands.push(command);
    return this.conflict ? { status: "allocation_request_conflict" as const } : { status: "created" as const };
  }
}

test("issues a signed grant bound to the trusted allocation and persists matching reservation", async () => {
  const store = new FakeStore();
  let signed: AdmissionGrantClaims | undefined;
  const service = createReservationIssuer({
    store,
    signer: { async sign(claims) { signed = claims; return "signed.jwt"; } },
    issuer: "https://api.plaguestrike.example", audience: "psz-dedicated-admission",
    grantLifetimeSeconds: 90, protocolVersion: 1, now: () => 1_900_000_000,
    createId: (() => { let n = 0; return () => "generated-" + (++n); })(),
  });
  const result = await service.issue(identity, allocation);
  assert.equal(result.status, "issued");
  if (result.status !== "issued") return;
  assert.equal(result.token, "signed.jwt");
  assert.equal(signed?.sub, identity.accountId);
  assert.equal(signed?.match_id, allocation.matchId);
  assert.equal(signed?.server_instance_id, allocation.serverInstanceId);
  assert.equal(signed?.reservation_id, result.reservationId);
  assert.equal(store.commands[0]?.reservationId, result.reservationId);
  assert.equal(store.commands[0]?.accountId, identity.accountId);
});

test("does not return a token when the allocation request was already processed", async () => {
  const store = new FakeStore();
  store.conflict = true;
  const service = createReservationIssuer({
    store, signer: { async sign() { return "never-returned"; } },
    issuer: "https://api.plaguestrike.example", audience: "psz-dedicated-admission",
    grantLifetimeSeconds: 90, protocolVersion: 1, now: () => 1_900_000_000,
    createId: () => "generated-id",
  });
  assert.deepEqual(await service.issue(identity, allocation), { status: "allocation_request_conflict" });
});

test("signing failure creates no reservation", async () => {
  const store = new FakeStore();
  const service = createReservationIssuer({
    store, signer: { async sign() { throw new Error("signer unavailable"); } },
    issuer: "https://api.plaguestrike.example", audience: "psz-dedicated-admission",
    grantLifetimeSeconds: 90, protocolVersion: 1, now: () => 1_900_000_000,
    createId: () => "generated-id",
  });
  await assert.rejects(() => service.issue(identity, allocation));
  assert.equal(store.commands.length, 0);
});

test("rejects malformed allocation identifiers", async () => {
  const store = new FakeStore();
  const service = createReservationIssuer({
    store, signer: { async sign() { return "token"; } },
    issuer: "https://api.plaguestrike.example", audience: "psz-dedicated-admission",
    grantLifetimeSeconds: 90, protocolVersion: 1,
  });
  await assert.rejects(() => service.issue(identity, { ...allocation, serverInstanceId: " " }));
  assert.equal(store.commands.length, 0);
});
