import assert from "node:assert/strict";
import test from "node:test";
import { createCsrfProtection } from "./csrf-protection.js";

const binding = "a".repeat(64);
test("CSRF token is bound to the authenticated session and verified in constant-time comparison", () => {
  const csrf = createCsrfProtection({ secret: "psz-csrf-test-secret-with-at-least-32-chars" });
  const token = csrf.issue(binding);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(csrf.verify(new Request("https://api.example", { headers: { "x-psz-csrf": token } }), { sessionBindingSecret: binding }), true);
  assert.equal(csrf.verify(new Request("https://api.example", { headers: { "x-psz-csrf": token } }), { sessionBindingSecret: "b".repeat(64) }), false);
  assert.equal(csrf.verify(new Request("https://api.example"), { sessionBindingSecret: binding }), false);
});
test("CSRF protection rejects weak secrets and malformed bindings", () => {
  assert.throws(() => createCsrfProtection({ secret: "too-short" }));
  const csrf = createCsrfProtection({ secret: "psz-csrf-test-secret-with-at-least-32-chars" });
  assert.throws(() => csrf.issue("invalid"));
});
