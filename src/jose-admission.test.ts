import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
  ADMISSION_GRANT_TYP,
  createJoseAdmissionGrantIssuer,
  createJoseAdmissionGrantVerifier,
} from "./jose-admission.js";
import type { AdmissionGrantClaims } from "./admission.js";

const NOW = Math.floor(Date.now() / 1000);
const claims: AdmissionGrantClaims = {
  iss: "https://api.plaguestrike.example",
  aud: "psz-dedicated-admission",
  sub: "psz-account-1001",
  jti: "grant-jose-test-0001",
  iat: NOW,
  nbf: NOW,
  exp: NOW + 60,
  match_id: "match-2001",
  server_instance_id: "PS-10003",
  server_process_generation: 1,
  reservation_id: "reservation-3001",
  identity_provider: "steam",
  identity_subject: "76561198000000001",
  protocol_version: 1,
};

function makeKeys() {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" });
}

async function setup() {
  const { privateKey, publicKey } = makeKeys();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const issuer = await createJoseAdmissionGrantIssuer({
    privateKeyPem, issuer: claims.iss, audience: claims.aud, maxGrantLifetimeSeconds: 120, keyId: "test-key-1",
  });
  const verifier = await createJoseAdmissionGrantVerifier({
    publicKeyPem, issuer: claims.iss, audience: claims.aud, clockSkewSeconds: 0,
  });
  return { issuer, verifier, privateKeyPem, publicKeyPem };
}

test("signs and verifies a valid ES256 admission grant", async () => {
  const { issuer, verifier } = await setup();
  const token = await issuer.sign(claims);
  const result = await verifier.verify(token);
  assert.equal(result.status, "verified");
  if (result.status === "verified") {
    assert.deepEqual(result.payload, {
      iss: claims.iss, aud: claims.aud, sub: claims.sub, jti: claims.jti,
      iat: claims.iat, nbf: claims.nbf, exp: claims.exp,
      match_id: claims.match_id, server_instance_id: claims.server_instance_id,
    server_process_generation: claims.server_process_generation,
      server_process_generation: claims.server_process_generation,
      reservation_id: claims.reservation_id, identity_provider: claims.identity_provider,
      identity_subject: claims.identity_subject, protocol_version: claims.protocol_version,
    });
  }
});

test("rejects a token signed by a different private key", async () => {
  const { verifier } = await setup();
  const attacker = await setup();
  const token = await attacker.issuer.sign(claims);
  assert.deepEqual(await verifier.verify(token), { status: "invalid" });
});

test("rejects an unexpected protected typ header", async () => {
  const { privateKey, publicKey } = makeKeys();
  const { SignJWT } = await import("jose");
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const signingKey = (await import("jose")).importPKCS8(privateKeyPem, "ES256");
  const [key, verifier] = await Promise.all([signingKey, createJoseAdmissionGrantVerifier({
    publicKeyPem, issuer: claims.iss, audience: claims.aud, clockSkewSeconds: 0,
  })]);
  const token = await new SignJWT({
    match_id: claims.match_id, server_instance_id: claims.server_instance_id,
    server_process_generation: claims.server_process_generation,
    reservation_id: claims.reservation_id, identity_provider: claims.identity_provider,
    identity_subject: claims.identity_subject, protocol_version: claims.protocol_version,
  }).setProtectedHeader({ alg: "ES256", typ: "JWT" })
    .setIssuer(claims.iss).setAudience(claims.aud).setSubject(claims.sub).setJti(claims.jti)
    .setIssuedAt(claims.iat).setNotBefore(claims.nbf).setExpirationTime(claims.exp).sign(key);
  assert.equal(ADMISSION_GRANT_TYP, "psz-admission+jwt");
  assert.deepEqual(await verifier.verify(token), { status: "invalid" });
});

test("rejects a token with the wrong audience", async () => {
  const { privateKey, publicKey } = makeKeys();
  const { SignJWT, importPKCS8 } = await import("jose");
  const key = await importPKCS8(privateKey.export({ type: "pkcs8", format: "pem" }).toString(), "ES256");
  const verifier = await createJoseAdmissionGrantVerifier({
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    issuer: claims.iss, audience: claims.aud, clockSkewSeconds: 0,
  });
  const token = await new SignJWT({
    match_id: claims.match_id, server_instance_id: claims.server_instance_id,
    reservation_id: claims.reservation_id, identity_provider: claims.identity_provider,
    identity_subject: claims.identity_subject, protocol_version: claims.protocol_version,
  }).setProtectedHeader({ alg: "ES256", typ: ADMISSION_GRANT_TYP })
    .setIssuer(claims.iss).setAudience("another-service").setSubject(claims.sub).setJti(claims.jti)
    .setIssuedAt(claims.iat).setNotBefore(claims.nbf).setExpirationTime(claims.exp).sign(key);
  assert.deepEqual(await verifier.verify(token), { status: "invalid" });
});

test("issuer refuses a grant whose lifetime exceeds policy", async () => {
  const { issuer } = await setup();
  await assert.rejects(() => issuer.sign({ ...claims, exp: claims.iat + 121 }));
});

test("issuer refuses claims for another issuer", async () => {
  const { issuer } = await setup();
  await assert.rejects(() => issuer.sign({ ...claims, iss: "https://attacker.example" }));
});
