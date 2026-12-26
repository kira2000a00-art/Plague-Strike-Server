import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, resolve, join } from "node:path";

const TOKEN = /^psza_[A-Za-z0-9_-]{43}$/;
const UNIT_NAME = /^[A-Za-z0-9_.@:-]{1,180}\.service$/;
const CREDENTIAL_NAME = "COMMUNITY_AGENT_TOKEN";
const MAX_CREDENTIAL_BYTES = 256;

export interface CommunityAgentRuntimeConfig {
  apiOrigin: string;
  agentVersion: string;
  agentCredential: string;
  processGeneration: string;
  serverUnitName: string;
}

export type CommunityAgentRuntimeEnvironment = Readonly<Record<string, string | undefined>>;

function exactHttpsOrigin(value: string | undefined): string {
  if (!value || value.length > 512) throw new Error("COMMUNITY_AGENT_API_ORIGIN_REQUIRED");
  let parsed: URL;
  try { parsed = new URL(value); }
  catch { throw new Error("COMMUNITY_AGENT_API_ORIGIN_INVALID"); }
  if (parsed.protocol !== "https:" || parsed.origin !== value || parsed.pathname !== "/" ||
      parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("COMMUNITY_AGENT_API_ORIGIN_INVALID");
  }
  return parsed.origin;
}

function validateAgentVersion(value: string | undefined): string {
  if (!value || !/^[A-Za-z0-9._+-]{1,64}$/.test(value)) {
    throw new Error("COMMUNITY_AGENT_VERSION_INVALID");
  }
  return value;
}

function validateUnitName(value: string | undefined): string {
  if (!value || !UNIT_NAME.test(value) || value.includes("..")) {
    throw new Error("COMMUNITY_SERVER_SYSTEMD_UNIT_INVALID");
  }
  return value;
}

async function readCredential(directoryValue: string | undefined): Promise<string> {
  if (!directoryValue || !isAbsolute(directoryValue) || resolve(directoryValue) !== directoryValue) {
    throw new Error("SYSTEMD_CREDENTIAL_DIRECTORY_INVALID");
  }
  let canonicalDirectory: string;
  try { canonicalDirectory = await realpath(directoryValue); }
  catch { throw new Error("SYSTEMD_CREDENTIAL_DIRECTORY_UNAVAILABLE"); }
  if (canonicalDirectory !== directoryValue) throw new Error("SYSTEMD_CREDENTIAL_DIRECTORY_INVALID");

  let directoryInfo;
  try { directoryInfo = await lstat(directoryValue); }
  catch { throw new Error("SYSTEMD_CREDENTIAL_DIRECTORY_UNAVAILABLE"); }
  if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink() || (directoryInfo.mode & 0o077) !== 0) {
    throw new Error("SYSTEMD_CREDENTIAL_DIRECTORY_UNSAFE");
  }

  const path = join(directoryValue, CREDENTIAL_NAME);
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new Error("COMMUNITY_AGENT_CREDENTIAL_UNAVAILABLE");
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 ||
        info.size < 1 || info.size > MAX_CREDENTIAL_BYTES) {
      throw new Error("COMMUNITY_AGENT_CREDENTIAL_UNSAFE");
    }
    const raw = await handle.readFile({ encoding: "utf8" });
    if (Buffer.byteLength(raw, "utf8") > MAX_CREDENTIAL_BYTES) {
      throw new Error("COMMUNITY_AGENT_CREDENTIAL_UNSAFE");
    }
    const token = raw.endsWith("\r\n") ? raw.slice(0, -2) : raw.endsWith("\n") ? raw.slice(0, -1) : raw;
    if (!TOKEN.test(token)) throw new Error("COMMUNITY_AGENT_CREDENTIAL_INVALID");
    return token;
  } finally {
    await handle.close();
  }
}

/**
 * Load non-secret runtime settings from the service environment and the Agent
 * bearer token from systemd's private credential directory. A fresh process
 * generation is created for every daemon start.
 */
export async function loadCommunityAgentRuntimeConfig(
  environment: CommunityAgentRuntimeEnvironment = process.env,
): Promise<CommunityAgentRuntimeConfig> {
  const apiOrigin = exactHttpsOrigin(environment.PSZ_COMMUNITY_AGENT_API_ORIGIN);
  const agentVersion = validateAgentVersion(environment.PSZ_COMMUNITY_AGENT_VERSION);
  const serverUnitName = validateUnitName(environment.PSZ_COMMUNITY_SERVER_UNIT);
  const agentCredential = await readCredential(environment.CREDENTIALS_DIRECTORY);
  return {
    apiOrigin,
    agentVersion,
    agentCredential,
    processGeneration: randomUUID(),
    serverUnitName,
  };
}
