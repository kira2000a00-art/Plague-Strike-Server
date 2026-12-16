import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readConfigValue, requiredConfigValue } from "./worker-config-value.js";

test("reads direct environment values and required values", () => {
  assert.equal(readConfigValue({ SECRET: "direct" }, "SECRET"), "direct");
  assert.equal(requiredConfigValue({ SECRET: "  direct  " }, "SECRET"), "direct");
  assert.throws(() => requiredConfigValue({}, "SECRET"), /Missing required/);
});

test("reads NAME_FILE only from an absolute path", () => {
  const dir = mkdtempSync(join(tmpdir(), "psz-config-"));
  try {
    const path = join(dir, "secret");
    writeFileSync(path, "from-file");
    assert.equal(readConfigValue({ SECRET_FILE: path }, "SECRET"), "from-file");
    assert.throws(() => readConfigValue({ SECRET_FILE: "relative-secret" }, "SECRET"), /absolute path/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("reads systemd credentials from CREDENTIALS_DIRECTORY", () => {
  const dir = mkdtempSync(join(tmpdir(), "psz-credentials-"));
  try {
    writeFileSync(join(dir, "SECRET"), "from-systemd");
    assert.equal(readConfigValue({ CREDENTIALS_DIRECTORY: dir }, "SECRET"), "from-systemd");
    assert.throws(() => readConfigValue({ CREDENTIALS_DIRECTORY: "relative" }, "SECRET"), /absolute path/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("rejects duplicate sources instead of silently selecting precedence", () => {
  const dir = mkdtempSync(join(tmpdir(), "psz-config-conflict-"));
  try {
    const path = join(dir, "secret");
    writeFileSync(path, "file");
    assert.throws(() => readConfigValue({ SECRET: "direct", SECRET_FILE: path }, "SECRET"), /exactly one source/);
    writeFileSync(join(dir, "SECRET"), "credential");
    assert.throws(() => readConfigValue({
      SECRET: "direct", CREDENTIALS_DIRECTORY: dir,
    }, "SECRET"), /exactly one source/);
    assert.throws(() => readConfigValue({
      SECRET_FILE: path, CREDENTIALS_DIRECTORY: dir,
    }, "SECRET"), /exactly one source/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("missing systemd credential does not mask a configured direct fallback", () => {
  const dir = mkdtempSync(join(tmpdir(), "psz-credentials-missing-"));
  try {
    assert.equal(readConfigValue({ SECRET: "fallback", CREDENTIALS_DIRECTORY: dir }, "SECRET"), "fallback");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
