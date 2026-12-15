import { FileServerDirectoryStore } from "./file-store.js";
import { createDirectoryHandler } from "./http-handler.js";

/**
 * Composes the HTTP directory API with local persistent-volume storage.
 * The returned handler is suitable for a Node runtime that adapts Web
 * Request/Response objects; it does not start an HTTP listener itself.
 */
export function createFileBackedDirectoryHandler(snapshotPath: string) {
  const store = new FileServerDirectoryStore(snapshotPath);
  return createDirectoryHandler(store);
}
