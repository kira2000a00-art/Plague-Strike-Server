import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/**
 * Reads a required value from a systemd credential when CREDENTIALS_DIRECTORY
 * is present, otherwise from the process environment for local development.
 * A configured credential directory is authoritative: missing credentials do
 * not fall back to environment variables.
 */
export function requiredCredentialOrEnvironment(
  env: NodeJS.ProcessEnv,
  name: string,
): string {
  if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(name)) {
    throw new TypeError("Invalid credential name.");
  }

  const credentialsDirectory = env.CREDENTIALS_DIRECTORY?.trim();
  if (credentialsDirectory) {
    if (!isAbsolute(credentialsDirectory)) {
      throw new Error("CREDENTIALS_DIRECTORY must be an absolute path.");
    }
    const credentialPath = join(credentialsDirectory, name);
    if (!existsSync(credentialPath)) {
      throw new Error(`Required systemd credential is missing: ${name}`);
    }
    let value: string;
    try {
      value = readFileSync(credentialPath, "utf8");
    } catch {
      throw new Error(`Required systemd credential could not be read: ${name}`);
    }
    if (env[name] !== undefined) {
      throw new Error(`${name} must not be supplied both as an environment variable and a systemd credential.`);
    }
    if (!value.trim()) throw new Error(`Required systemd credential is empty: ${name}`);
    return value.trim();
  }

  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable or systemd credential: ${name}`);
  return value;
}
