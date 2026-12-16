import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export interface TrustedProviderAdapterPathOptions {
  trustedRoot?: string;
  ownerUid?: number;
}

/**
 * Provider adapters execute in-process with worker privileges. Only load regular,
 * root-owned, non-writable files from the dedicated immutable adapter directory.
 */
export async function assertTrustedProviderAdapterPath(
  modulePath: string,
  options: TrustedProviderAdapterPathOptions = {},
): Promise<string> {
  const trustedRoot = resolve(options.trustedRoot ?? "/opt/plague-strike/providers");
  const ownerUid = options.ownerUid ?? 0;
  if (!Number.isSafeInteger(ownerUid) || ownerUid < 0) {
    throw new TypeError("Trusted provider adapter owner UID is invalid.");
  }
  if (typeof modulePath !== "string" || !isAbsolute(modulePath) || modulePath.includes("\0")) {
    throw new Error("Provider adapter path must be an absolute filesystem path.");
  }

  const candidate = resolve(modulePath);
  const rel = relative(trustedRoot, candidate);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new Error("Provider adapter must be located inside the trusted adapter directory.");
  }

  const rootInfo = await lstat(trustedRoot);
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() ||
      rootInfo.uid !== ownerUid || (rootInfo.mode & 0o022) !== 0) {
    throw new Error("Trusted provider adapter directory ownership or permissions are unsafe.");
  }

  const resolvedCandidate = await realpath(candidate);
  if (resolvedCandidate !== candidate) {
    throw new Error("Provider adapter path must not contain symbolic links.");
  }

  let directory = dirname(candidate);
  while (directory !== trustedRoot) {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() ||
        info.uid !== ownerUid || (info.mode & 0o022) !== 0) {
      throw new Error("Provider adapter directory ownership or permissions are unsafe.");
    }
    const parent = dirname(directory);
    if (parent === directory) throw new Error("Provider adapter escaped its trusted directory.");
    directory = parent;
  }

  const fileInfo = await lstat(candidate);
  if (!fileInfo.isFile() || fileInfo.isSymbolicLink() ||
      fileInfo.uid !== ownerUid || (fileInfo.mode & 0o022) !== 0) {
    throw new Error("Provider adapter file ownership or permissions are unsafe.");
  }
  return candidate;
}

/** Test-only override for process integration tests; production always uses the root-owned default. */
export async function resolveTrustedProviderAdapterPath(modulePath: string): Promise<string> {
  if (process.env.NODE_ENV === "test") {
    const testRoot = process.env.PSZ_TEST_PROVIDER_ADAPTER_ROOT;
    if (testRoot) {
      return assertTrustedProviderAdapterPath(modulePath, {
        trustedRoot: testRoot,
        ownerUid: typeof process.getuid === "function" ? process.getuid() : 0,
      });
    }
  }
  return assertTrustedProviderAdapterPath(modulePath);
}
