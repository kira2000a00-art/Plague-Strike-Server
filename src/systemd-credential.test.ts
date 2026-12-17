import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { requiredCredentialOrEnvironment } from "./systemd-credential.js";

test("reads a value from the systemd credential directory", () => {
  const directory = mkdtempSync(join(tmpdir(), "psz-credential-"));
  try {
    writeFileSync(join(directory, "DATABASE_URL"), "postgresql://worker@localhost/psz\n", { mode: 0o600 });
    assert.equal(requiredCredentialOrEnvironment({ CREDENTIALS_DIRECTORY: directory }, "DATABASE_URL"),
      "postgresql://worker@localhost/psz");
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("uses environment values for local development when no credential directory is set", () => {
  assert.equal(requiredCredentialOrEnvironment({ DATABASE_URL: "postgresql://worker@localhost/psz" }, "DATABASE_URL"),
    "postgresql://worker@localhost/psz");
});

test("does not fall back to environment when the systemd credential is missing", () => {
  const directory = mkdtempSync(join(tmpdir(), "psz-credential-"));
  try {
    assert.throws(
      () => requiredCredentialOrEnvironment({
        CREDENTIALS_DIRECTORY: directory,
        DATABASE_URL: "postgresql://should-not-be-used",
      }, "DATABASE_URL"),
      /credential is missing/,
    );
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("rejects duplicate environment and credential sources", () => {
  const directory = mkdtempSync(join(tmpdir(), "psz-credential-"));
  try {
    writeFileSync(join(directory, "DATABASE_URL"), "postgresql://worker@localhost/psz");
    assert.throws(
      () => requiredCredentialOrEnvironment({
        CREDENTIALS_DIRECTORY: directory,
        DATABASE_URL: "postgresql://other@localhost/psz",
      }, "DATABASE_URL"),
      /both as an environment variable and a systemd credential/,
    );
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("rejects a non-absolute credential directory and invalid credential names", () => {
  assert.throws(() => requiredCredentialOrEnvironment({ CREDENTIALS_DIRECTORY: "relative" }, "DATABASE_URL"),
    /absolute path/);
  assert.throws(() => requiredCredentialOrEnvironment({}, "../DATABASE_URL"), /Invalid credential name/);
});

test("rejects empty credential files", () => {
  const directory = mkdtempSync(join(tmpdir(), "psz-credential-"));
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "DATABASE_URL"), " \n");
    assert.throws(() => requiredCredentialOrEnvironment({ CREDENTIALS_DIRECTORY: directory }, "DATABASE_URL"),
      /credential is empty/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
