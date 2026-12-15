import assert from "node:assert/strict";
import test from "node:test";
import { createAesGcmReservationTokenProtector } from "./reservation-token-protector.js";

test("AES-GCM protector recovers the exact token only with the same context", async () => {
  const protector = createAesGcmReservationTokenProtector(Buffer.alloc(32, 7));
  const token = "eyJhbGciOiJFUzI1NiJ9.signed-admission-grant.signature";
  const protectedToken = await protector.seal(token, "allocation-1:fingerprint");
  assert.notEqual(protectedToken, token);
  assert.equal(await protector.open(protectedToken, "allocation-1:fingerprint"), token);
  await assert.rejects(
    () => protector.open(protectedToken, "allocation-2:fingerprint"),
  );
});

test("AES-GCM protector rejects invalid key lengths and malformed envelopes", async () => {
  assert.throws(() => createAesGcmReservationTokenProtector(Buffer.alloc(31)));
  const protector = createAesGcmReservationTokenProtector(Buffer.alloc(32, 9));
  await assert.rejects(() => protector.open("v1.bad.bad.bad", "context"));
  await assert.rejects(() => protector.seal("", "context"));
});
