import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertTrustedProviderAdapterPath } from "./trusted-provider-adapter-path.js";

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "psz-provider-adapter-"));
  const root = join(base, "providers");
  mkdirSync(root, { mode: 0o755 });
  const nested = join(root, "vendor");
  mkdirSync(nested, { mode: 0o755 });
  const file = join(nested, "adapter.mjs");
  writeFileSync(file, "export const adapter = true;\n", { mode: 0o644 });
  return { base, root, nested, file };
}

const ownerUid = typeof process.getuid === "function" ? process.getuid() : 0;

test("accepts a root-owned, non-writable regular adapter under the trusted root", async () => {
  const f = fixture();
  try {
    assert.equal(await assertTrustedProviderAdapterPath(f.file, { trustedRoot: f.root, ownerUid }), f.file);
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("rejects adapter paths outside the dedicated trusted directory", async () => {
  const f = fixture();
  const outside = join(f.base, "outside.mjs");
  writeFileSync(outside, "export {};\n", { mode: 0o644 });
  try {
    await assert.rejects(assertTrustedProviderAdapterPath(outside, { trustedRoot: f.root, ownerUid }), /inside the trusted adapter directory/);
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("rejects group- or world-writable adapter files and directories", async () => {
  const f = fixture();
  try {
    chmodSync(f.file, 0o664);
    await assert.rejects(assertTrustedProviderAdapterPath(f.file, { trustedRoot: f.root, ownerUid }), /file ownership or permissions/);
    chmodSync(f.file, 0o644);
    chmodSync(f.nested, 0o775);
    await assert.rejects(assertTrustedProviderAdapterPath(f.file, { trustedRoot: f.root, ownerUid }), /directory ownership or permissions/);
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("rejects symbolic links for adapter files and intermediate directories", async () => {
  const f = fixture();
  const linkedFile = join(f.nested, "linked.mjs");
  const linkedDirectory = join(f.root, "linked");
  try {
    symlinkSync(f.file, linkedFile);
    await assert.rejects(assertTrustedProviderAdapterPath(linkedFile, { trustedRoot: f.root, ownerUid }), /symbolic links/);
    symlinkSync(f.nested, linkedDirectory);
    await assert.rejects(
      assertTrustedProviderAdapterPath(join(linkedDirectory, "adapter.mjs"), { trustedRoot: f.root, ownerUid }),
      /symbolic links/,
    );
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("rejects a writable or symbolic-link trusted root", async () => {
  const f = fixture();
  const alias = join(f.base, "providers-alias");
  try {
    chmodSync(f.root, 0o775);
    await assert.rejects(assertTrustedProviderAdapterPath(f.file, { trustedRoot: f.root, ownerUid }), /directory ownership or permissions/);
    chmodSync(f.root, 0o755);
    symlinkSync(f.root, alias);
    await assert.rejects(assertTrustedProviderAdapterPath(join(alias, "vendor", "adapter.mjs"), { trustedRoot: alias, ownerUid }));
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});

test("rejects adapter files and directories owned by an unexpected UID", async () => {
  const f = fixture();
  try {
    await assert.rejects(
      assertTrustedProviderAdapterPath(f.file, { trustedRoot: f.root, ownerUid: ownerUid + 1 }),
      /ownership or permissions are unsafe/,
    );
  } finally {
    rmSync(f.base, { recursive: true, force: true });
  }
});
