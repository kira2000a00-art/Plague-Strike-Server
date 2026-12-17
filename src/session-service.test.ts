import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createSessionAuthenticator, createSessionService, type NewSession, type SessionStore, type StoredSession } from "./session-service.js";

class MemorySessionStore implements SessionStore {
  rows = new Map<string, StoredSession>();
  consumed = new Set<string>();
  async create(s: NewSession) { this.rows.set(s.tokenHash, { ...s, revokedAt: null }); }
  async findActiveByTokenHash(hash: string, now: Date) {
    const s = this.rows.get(hash);
    if (!s) return null;
    if (s.revokedAt || s.expiresAt <= now || s.absoluteExpiresAt <= now) return null;
    if (this.consumed.has(hash)) {
      for (const [key, current] of this.rows) {
        if (current.id === s.id && !this.consumed.has(key)) current.revokedAt = now;
      }
      return null;
    }
    return s;
  }
  async extend(i: {id:string;tokenHash:string;now:Date;expiresAt:Date}) {
    const s = this.rows.get(i.tokenHash);
    if (!s || s.id !== i.id || s.revokedAt || this.consumed.has(i.tokenHash) || s.expiresAt <= i.now) return false;
    s.expiresAt = i.expiresAt; return true;
  }
  async rotate(i: {id:string;oldTokenHash:string;newTokenHash:string;now:Date;expiresAt:Date}) {
    const s = this.rows.get(i.oldTokenHash);
    if (!s || s.id !== i.id || s.revokedAt || this.consumed.has(i.oldTokenHash) || s.expiresAt <= i.now) return false;
    this.consumed.add(i.oldTokenHash);
    this.rows.set(i.newTokenHash, { ...s, tokenHash: i.newTokenHash, expiresAt: i.expiresAt });
    return true;
  }
  async revoke(i: {id:string;tokenHash:string;now:Date}) {
    const s = this.rows.get(i.tokenHash);
    if (!s || s.id !== i.id || s.revokedAt || this.consumed.has(i.tokenHash)) return false;
    s.revokedAt = i.now; return true;
  }
}
const pepper = "0123456789abcdef0123456789abcdef";

test("issues an opaque token and persists only its digest", async () => {
  const store = new MemorySessionStore();
  const service = createSessionService({ store, bindingPepper: pepper });
  const issued = await service.issue("psz-account-1");
  assert.match(issued.token, /^pszs_[A-Za-z0-9_-]{43}$/);
  assert.equal([...store.rows.values()][0]?.tokenHash === issued.token, false);
  assert.deepEqual((await service.authenticateToken(issued.token))?.accountId, "psz-account-1");
});

test("extends idle expiry without exceeding absolute expiry", async () => {
  const store = new MemorySessionStore();
  let clock = new Date("2026-01-01T00:00:00Z");
  const service = createSessionService({ store, bindingPepper: pepper, idleLifetimeSeconds: 300, absoluteLifetimeSeconds: 600, now: () => clock });
  const issued = await service.issue("account-2");
  clock = new Date("2026-01-01T00:04:00Z");
  assert.ok(await service.extend(issued.token));
  clock = new Date("2026-01-01T00:10:01Z");
  assert.equal(await service.authenticateToken(issued.token), null);
  assert.equal(await service.extend(issued.token), null);
});

test("revokes a session and rejects it afterwards", async () => {
  const store = new MemorySessionStore();
  const service = createSessionService({ store, bindingPepper: pepper });
  const issued = await service.issue("account-3");
  assert.equal(await service.revoke(issued.token), true);
  assert.equal(await service.authenticateToken(issued.token), null);
  assert.equal(await service.revoke(issued.token), false);
});

test("rotation returns a new valid token and consumes the previous digest", async () => {
  const store = new MemorySessionStore();
  const service = createSessionService({ store, bindingPepper: pepper });
  const issued = await service.issue("account-rotate");
  const rotated = await service.rotate(issued.token);
  assert.ok(rotated);
  assert.notEqual(rotated.token, issued.token);
  assert.equal((await service.authenticateToken(rotated.token))?.accountId, "account-rotate");
  const oldHash = createHash("sha256").update(issued.token, "utf8").digest("hex");
  assert.equal(store.consumed.has(oldHash), true);
});

test("reuse of a rotated token revokes the active session", async () => {
  const store = new MemorySessionStore();
  const service = createSessionService({ store, bindingPepper: pepper });
  const issued = await service.issue("account-reuse");
  const rotated = await service.rotate(issued.token);
  assert.ok(rotated);
  assert.equal(await service.authenticateToken(issued.token), null);
  assert.equal(await service.authenticateToken(rotated.token), null);
});

test("only one concurrent rotation succeeds", async () => {
  const store = new MemorySessionStore();
  const service = createSessionService({ store, bindingPepper: pepper });
  const issued = await service.issue("account-race");
  const results = await Promise.all([service.rotate(issued.token), service.rotate(issued.token)]);
  assert.equal(results.filter(Boolean).length, 1);
});

test("authenticator accepts exactly one cookie or Bearer transport", async () => {
  const store = new MemorySessionStore();
  const service = createSessionService({ store, bindingPepper: pepper });
  const issued = await service.issue("account-4");
  const authenticate = createSessionAuthenticator({ service, cookieName: "__Host-psz_session" });
  const bearer = await authenticate(new Request("https://psz.example/api", { headers: { authorization: `Bearer ${issued.token}` } }));
  assert.equal(bearer?.transport, "bearer");
  const cookie = await authenticate(new Request("https://psz.example/api", { headers: { cookie: `__Host-psz_session=${issued.token}` } }));
  assert.equal(cookie?.transport, "cookie");
  const ambiguous = await authenticate(new Request("https://psz.example/api", { headers: {
    authorization: `Bearer ${issued.token}`, cookie: `__Host-psz_session=${issued.token}`,
  } }));
  assert.equal(ambiguous, null);
  const malformedCookie = await authenticate(new Request("https://psz.example/api", { headers: {
    cookie: "__Host-psz_session=%E0%A4%A",
  } }));
  assert.equal(malformedCookie, null);
});

test("rejects malformed credentials and invalid configuration", async () => {
  const store = new MemorySessionStore();
  const service = createSessionService({ store, bindingPepper: pepper });
  assert.equal(await service.authenticateToken("not-a-token"), null);
  assert.throws(() => createSessionService({ store, bindingPepper: "short" }));
  const auth = createSessionAuthenticator({ service, cookieName: "__Host-psz_session" });
  assert.equal(await auth(new Request("https://psz.example", { headers: { authorization: "Basic abc" } })), null);
});


test("authenticator rejects duplicate session cookies instead of selecting the first", async () => {
  const store = new MemorySessionStore();
  const service = createSessionService({ store, bindingPepper: pepper });
  const issued = await service.issue("account-duplicate-cookie");
  const authenticate = createSessionAuthenticator({ service, cookieName: "__Host-psz_session" });

  const sameValue = await authenticate(new Request("https://psz.example/api", { headers: {
    cookie: `__Host-psz_session=${issued.token}; __Host-psz_session=${issued.token}`,
  } }));
  assert.equal(sameValue, null);

  const conflictingValue = await authenticate(new Request("https://psz.example/api", { headers: {
    cookie: `__Host-psz_session=${issued.token}; __Host-psz_session=pszs_${"b".repeat(43)}`,
  } }));
  assert.equal(conflictingValue, null);
});

test("authenticator continues to accept one valid session cookie", async () => {
  const store = new MemorySessionStore();
  const service = createSessionService({ store, bindingPepper: pepper });
  const issued = await service.issue("account-single-cookie");
  const authenticate = createSessionAuthenticator({ service, cookieName: "__Host-psz_session" });
  const result = await authenticate(new Request("https://psz.example/api", { headers: {
    cookie: `other=value; __Host-psz_session=${issued.token}`,
  } }));
  assert.equal(result?.accountId, "account-single-cookie");
  assert.equal(result?.transport, "cookie");
});
