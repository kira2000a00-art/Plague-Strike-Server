import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/**
 * Reads a configuration value from exactly one source:
 * direct environment, NAME_FILE, or systemd's CREDENTIALS_DIRECTORY/NAME.
 * Secret contents are never included in thrown errors.
 */
export function readConfigValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  const filePathRaw = env[`${name}_FILE`];
  const credentialsDirectory = env.CREDENTIALS_DIRECTORY?.trim();
  let fileValue: string | undefined;
  let credentialValue: string | undefined;

  if (filePathRaw !== undefined) {
    const filePath = filePathRaw.trim();
    if (!filePath || !isAbsolute(filePath)) {
      throw new Error(`${name}_FILE must be a non-empty absolute path.`);
    }
    try { fileValue = readFileSync(filePath, "utf8"); }
    catch { throw new Error(`${name}_FILE could not be read.`); }
  }

  if (credentialsDirectory) {
    if (!isAbsolute(credentialsDirectory)) {
      throw new Error("CREDENTIALS_DIRECTORY must be an absolute path.");
    }
    const credentialPath = join(credentialsDirectory, name);
    if (existsSync(credentialPath)) {
      try { credentialValue = readFileSync(credentialPath, "utf8"); }
      catch { throw new Error(`${name} systemd credential could not be read.`); }
    }
  }

  const sources = Number(direct !== undefined) + Number(fileValue !== undefined) +
    Number(credentialValue !== undefined);
  if (sources > 1) throw new Error(`${name} must be supplied by exactly one source.`);
  return credentialValue ?? fileValue ?? direct;
}

export function requiredConfigValue(env: NodeJS.ProcessEnv, name: string): string {
  const value = readConfigValue(env, name)?.trim();
  if (!value) throw new Error(`Missing required environment variable or credential: ${name}`);
  return value;
}

/**
 * Requires a systemd-delivered credential whenever systemd provides
 * CREDENTIALS_DIRECTORY. Environment/file fallback is retained only for
 * non-systemd development and test launches.
 */
export function requiredSystemdCredentialValue(env: NodeJS.ProcessEnv, name: string): string {
  const credentialsDirectory = env.CREDENTIALS_DIRECTORY?.trim();
  if (credentialsDirectory) {
    if (!isAbsolute(credentialsDirectory)) {
      throw new Error("CREDENTIALS_DIRECTORY must be an absolute path.");
    }
    if (env[name] !== undefined || env[`${name}_FILE`] !== undefined) {
      throw new Error(`${name} must be supplied only by its systemd credential.`);
    }
    let value: string;
    try {
      value = readFileSync(join(credentialsDirectory, name), "utf8").trim();
    } catch {
      throw new Error(`Missing required systemd credential: ${name}`);
    }
    if (!value) throw new Error(`Missing required systemd credential: ${name}`);
    return value;
  }
  return requiredConfigValue(env, name);
}
