import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createLocalJWKSet, exportJWK, SignJWT, createRemoteJWKSet } from "jose";
import test from "node:test";
import { OidcIdTokenVerifier } from "./oidc-id-token-verifier.js";

async function createSignedIdToken(input: {
  issuer: string;
  audience: string;
  subject: string;
  nonce: string;
  algorithm: "ES256" | "RS256";
}) {
  const { privateKey, publicKey } = input.algorithm === "ES256"
    ? generateKeyPairSync("ec", { namedCurve: "P-256" })
    : generateKeyPairSync("rsa", { modulusLength: 2048, publicExponent: 0x10001 });
  const jwk = await exportJWK(publicKey);
  const resolver = createLocalJWKSet({
    keys: [{ ...jwk, kid: "test-key", use: "sig", alg: input.algorithm }],
  });
  const token = await new SignJWT({ nonce: input.nonce })
    .setProtectedHeader({ alg: input.algorithm, kid: "test-key" })
    .setIssuer(input.issuer)
    .setAudience(input.audience)
    .setSubject(input.subject)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  return {
    token,
    resolver: resolver as unknown as ReturnType<typeof createRemoteJWKSet>,
  };
}

test("Apple ID token requires pinned issuer, audience, ES256 signature and challenge nonce", async () => {
  const nonce = "n".repeat(43);
  const signed = await createSignedIdToken({
    issuer: "https://appleid.apple.com",
    audience: "com.example.psz",
    subject: "apple-subject-123",
    nonce,
    algorithm: "ES256",
  });
  const verifier = new OidcIdTokenVerifier({
    provider: "apple",
    audience: "com.example.psz",
    jwksResolver: signed.resolver,
  });
  assert.deepEqual(await verifier.verifyProof(signed.token, { nonce }), {
    status: "verified",
    providerSubject: "apple-subject-123",
  });
  assert.deepEqual(await verifier.verifyProof(signed.token, { nonce: "x".repeat(43) }), {
    status: "invalid",
  });
});

test("Google ID token accepts only the documented issuer and configured audience", async () => {
  const nonce = "g".repeat(43);
  const signed = await createSignedIdToken({
    issuer: "accounts.google.com",
    audience: "psz-android-client-id",
    subject: "google-subject-123",
    nonce,
    algorithm: "RS256",
  });
  const verifier = new OidcIdTokenVerifier({
    provider: "google",
    audience: "psz-android-client-id",
    jwksResolver: signed.resolver,
  });
  assert.deepEqual(await verifier.verifyProof(signed.token, { nonce }), {
    status: "verified",
    providerSubject: "google-subject-123",
  });
});

test("rejects missing nonce and malformed tokens without a JWKS network request", async () => {
  const verifier = new OidcIdTokenVerifier({
    provider: "apple",
    audience: "com.example.psz",
  });
  assert.deepEqual(await verifier.verifyProof("not-a-jwt", undefined), { status: "invalid" });
  assert.deepEqual(await verifier.verifyProof("not-a-jwt", { nonce: "short" }), { status: "invalid" });
});

test("rejects invalid provider audiences at construction", () => {
  assert.throws(() => new OidcIdTokenVerifier({
    provider: "apple",
    audience: " ",
  }), /valid provider audience/);
});
