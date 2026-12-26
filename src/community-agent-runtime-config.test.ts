import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { loadCommunityAgentRuntimeConfig } from "./community-agent-runtime-config.js";

const token = "psza_" + "A".repeat(43);
const base = {
  PSZ_COMMUNITY_AGENT_API_ORIGIN: "https://api.example.test",
  PSZ_COMMUNITY_AGENT_VERSION: "0.1.0",
  PSZ_COMMUNITY_SERVER_UNIT: "psz-community-server@test-01.service",
};

async function withCredentials(
  callback: (directory: string) => Promise<void>,
  credential = token,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-runtime-config-"));
  try {
    const directory = join(root, "credentials");
    await mkdir(directory, { mode: 0o700 });
    await writeFile(join(directory, "COMMUNITY_AGENT_TOKEN"), credential, { mode: 0o400 });
    await chmod(directory, 0o700);
    await callback(directory);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("runtime config loads Agent credential only from systemd credential directory and generates fresh process generation", async () => {
  await withCredentials(async directory => {
    const environment = { ...base, CREDENTIALS_DIRECTORY: directory };
    const first = await loadCommunityAgentRuntimeConfig(environment);
    const second = await loadCommunityAgentRuntimeConfig(environment);

    assert.equal(first.apiOrigin, base.PSZ_COMMUNITY_AGENT_API_ORIGIN);
    assert.equal(first.agentVersion, base.PSZ_COMMUNITY_AGENT_VERSION);
    assert.equal(first.agentCredential, token);
    assert.equal(first.serverUnitName, base.PSZ_COMMUNITY_SERVER_UNIT);
    assert.match(first.processGeneration, /^[0-9a-f-]{36}$/);
    assert.notEqual(first.processGeneration, second.processGeneration);
  });
});

test("runtime config accepts one trailing newline but rejects malformed credentials", async () => {
  await withCredentials(async directory => {
    const config = await loadCommunityAgentRuntimeConfig({ ...base, CREDENTIALS_DIRECTORY: directory });
    assert.equal(config.agentCredential, token);
  }, token + "\n");

  for (const invalid of ["", token + "x", " " + token, token + "\n\n", "psza_short"]) {
    await withCredentials(async directory => {
      await assert.rejects(
        loadCommunityAgentRuntimeConfig({ ...base, CREDENTIALS_DIRECTORY: directory }),
        /COMMUNITY_AGENT_CREDENTIAL_INVALID|COMMUNITY_AGENT_CREDENTIAL_UNSAFE|COMMUNITY_AGENT_CREDENTIAL_UNAVAILABLE/,
      );
    }, invalid);
  }
});

test("runtime config rejects missing, symlinked, writable and malformed credential locations", async () => {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-runtime-config-"));
  try {
    const real = join(root, "real");
    await mkdir(real, { mode: 0o700 });
    await writeFile(join(real, "COMMUNITY_AGENT_TOKEN"), token, { mode: 0o400 });

    const link = join(root, "link");
    await symlink(real, link);
    await assert.rejects(
      loadCommunityAgentRuntimeConfig({ ...base, CREDENTIALS_DIRECTORY: link }),
      /SYSTEMD_CREDENTIAL_DIRECTORY_INVALID/,
    );
    await assert.rejects(
      loadCommunityAgentRuntimeConfig({ ...base, CREDENTIALS_DIRECTORY: join(root, "missing") }),
      /SYSTEMD_CREDENTIAL_DIRECTORY_UNAVAILABLE/,
    );
    await chmod(real, 0o720);
    await assert.rejects(
      loadCommunityAgentRuntimeConfig({ ...base, CREDENTIALS_DIRECTORY: real }),
      /SYSTEMD_CREDENTIAL_DIRECTORY_UNSAFE/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runtime config rejects credential symlinks and unsafe credential file modes", async () => {
  const root = await mkdtemp(join(tmpdir(), "psz-agent-runtime-config-"));
  try {
    const directory = join(root, "credentials");
    await import("node:fs/promises").then(fs => fs.mkdir(directory, { mode: 0o700 }));
    const target = join(root, "target");
    await writeFile(target, token, { mode: 0o400 });
    await symlink(target, join(directory, "COMMUNITY_AGENT_TOKEN"));
    await assert.rejects(
      loadCommunityAgentRuntimeConfig({ ...base, CREDENTIALS_DIRECTORY: directory }),
      /COMMUNITY_AGENT_CREDENTIAL_UNAVAILABLE/,
    );

    await rm(join(directory, "COMMUNITY_AGENT_TOKEN"));
    await writeFile(join(directory, "COMMUNITY_AGENT_TOKEN"), token, { mode: 0o600 });
    await chmod(join(directory, "COMMUNITY_AGENT_TOKEN"), 0o620);
    await assert.rejects(
      loadCommunityAgentRuntimeConfig({ ...base, CREDENTIALS_DIRECTORY: directory }),
      /COMMUNITY_AGENT_CREDENTIAL_UNSAFE/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runtime config rejects non-HTTPS origins and untrusted server unit names", async () => {
  await withCredentials(async directory => {
    for (const apiOrigin of [
      "http://api.example.test",
      "https://api.example.test/path",
      "https://user:pass@api.example.test",
      "https://api.example.test?token=x",
    ]) {
      await assert.rejects(
        loadCommunityAgentRuntimeConfig({ ...base, PSZ_COMMUNITY_AGENT_API_ORIGIN: apiOrigin, CREDENTIALS_DIRECTORY: directory }),
        /COMMUNITY_AGENT_API_ORIGIN_INVALID/,
      );
    }
    for (const serverUnitName of [
      "",
      "psz.service; touch /tmp/x",
      "../other.service",
      "psz-community-server@one",
    ]) {
      await assert.rejects(
        loadCommunityAgentRuntimeConfig({ ...base, PSZ_COMMUNITY_SERVER_UNIT: serverUnitName, CREDENTIALS_DIRECTORY: directory }),
        /COMMUNITY_SERVER_SYSTEMD_UNIT_INVALID/,
      );
    }
  });
});


test("runtime config requires a safe explicit Agent version", async () => {
  await withCredentials(async directory => {
    for (const version of ["", "agent version", "x".repeat(65), "../0.1.0"]) {
      await assert.rejects(
        loadCommunityAgentRuntimeConfig({
          ...base,
          PSZ_COMMUNITY_AGENT_VERSION: version,
          CREDENTIALS_DIRECTORY: directory,
        }),
        /COMMUNITY_AGENT_VERSION_INVALID/,
      );
    }
  });
});
