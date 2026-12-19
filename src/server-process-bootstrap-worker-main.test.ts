import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readRequiredSecret } from "./server-process-bootstrap-worker-main.js";

test("systemd credentials take precedence over environment values", async () => {
  const directory = await mkdtemp(join(tmpdir(), "psz-bootstrap-credentials-"));
  try {
    await writeFile(join(directory, "DATABASE_URL"), "postgresql://restricted@localhost/psz_test\n", { mode: 0o600 });
    await writeFile(join(directory, "SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64"), "test-key\n", { mode: 0o600 });

    assert.equal(await readRequiredSecret("DATABASE_URL", {
      CREDENTIALS_DIRECTORY: directory,
      DATABASE_URL: "postgresql://should-not-be-used@localhost/production",
    }), "postgresql://restricted@localhost/psz_test");
    assert.equal(await readRequiredSecret("SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64", {
      CREDENTIALS_DIRECTORY: directory,
      SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64: "environment-fallback",
    }), "test-key");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("systemd credential reader rejects relative directories and missing files", async () => {
  await assert.rejects(
    readRequiredSecret("DATABASE_URL", { CREDENTIALS_DIRECTORY: "relative/credentials" }),
    /must be an absolute path/i,
  );

  const directory = await mkdtemp(join(tmpdir(), "psz-bootstrap-credentials-empty-"));
  try {
    await assert.rejects(
      readRequiredSecret("DATABASE_URL", {
        CREDENTIALS_DIRECTORY: directory,
        DATABASE_URL: "postgresql://must-not-fallback@localhost/production",
      }),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("non-systemd launches may use explicit environment secrets", async () => {
  assert.equal(
    await readRequiredSecret("DATABASE_URL", {
      DATABASE_URL: "postgresql://development@localhost/psz_test",
    }),
    "postgresql://development@localhost/psz_test",
  );
  await assert.rejects(
    readRequiredSecret("DATABASE_URL", {}),
    /missing required secret/i,
  );
});
