import type {
  PSDirectoryStatus,
  PSRegion,
  PSServerDirectoryResponse,
  PSServerDirectoryQuery,
} from "./contracts.js";
import { filterAndSortServers } from "./directory.js";

export interface ServerDirectoryStore {
  getSnapshot(): Promise<PSServerDirectoryResponse | null>;
}

const VALID_REGIONS = new Set<PSRegion>([
  "europe",
  "north_america",
  "south_america",
  "asia",
  "oceania",
  "middle_east",
  "africa",
  "unknown",
]);

function json(
  body: unknown,
  status = 200,
  cacheControl = "no-store",
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function parseBoolean(value: string | null, name: string): boolean | undefined {
  if (value === null) return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new TypeError(`${name} must be true or false.`);
}

function parseDirectoryQuery(url: URL): PSServerDirectoryQuery {
  const query: PSServerDirectoryQuery = {};
  const region = url.searchParams.get("region");
  const gameMode = url.searchParams.get("gameMode");
  const map = url.searchParams.get("map");
  const sort = url.searchParams.get("sort");
  const minFreeSlots = url.searchParams.get("minFreeSlots");

  if (region !== null) {
    if (!VALID_REGIONS.has(region as PSRegion)) {
      throw new TypeError("region is not supported.");
    }
    query.region = region as PSRegion;
  }

  if (gameMode !== null) query.gameMode = gameMode;
  if (map !== null) query.map = map;

  const hideEmpty = parseBoolean(url.searchParams.get("hideEmpty"), "hideEmpty");
  const hideFull = parseBoolean(url.searchParams.get("hideFull"), "hideFull");
  if (hideEmpty !== undefined) query.hideEmpty = hideEmpty;
  if (hideFull !== undefined) query.hideFull = hideFull;

  if (minFreeSlots !== null) {
    if (!/^\d+$/.test(minFreeSlots)) {
      throw new TypeError("minFreeSlots must be a non-negative integer.");
    }
    query.minFreeSlots = Number(minFreeSlots);
  }

  if (sort !== null) {
    if (
      sort !== "players_desc" &&
      sort !== "players_asc" &&
      sort !== "name_asc"
    ) {
      throw new TypeError("sort is not supported.");
    }
    query.sort = sort;
  }

  return query;
}

/**
 * Framework-neutral HTTP handler for the public server directory.
 * A storage/cache implementation is injected; this module has no provider lock-in.
 */
export function createDirectoryHandler(store: ServerDirectoryStore) {
  return async function handleDirectoryRequest(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      return json({ error: "METHOD_NOT_ALLOWED" }, 405);
    }

    const url = new URL(request.url);

    if (url.pathname === "/v1/servers/status") {
      let snapshot: PSServerDirectoryResponse | null;
      try {
        snapshot = await store.getSnapshot();
      } catch {
        return json({
          error: "DIRECTORY_STORAGE_UNAVAILABLE",
          message: "The server directory is temporarily unavailable.",
        }, 503);
      }
      const status: PSDirectoryStatus = {
        available: snapshot !== null,
        lastSuccessfulUpdate: snapshot?.generatedAt ?? null,
        stale: snapshot?.stale ?? true,
        truncated: snapshot?.truncated ?? false,
      };
      return json(status);
    }

    if (url.pathname !== "/v1/servers") {
      return json({ error: "NOT_FOUND" }, 404);
    }

    let query: PSServerDirectoryQuery;
    try {
      query = parseDirectoryQuery(url);
    } catch (error) {
      return json({
        error: "INVALID_QUERY",
        message: error instanceof Error ? error.message : "Invalid query.",
      }, 400);
    }

    let snapshot: PSServerDirectoryResponse | null;
    try {
      snapshot = await store.getSnapshot();
    } catch {
      return json({
        error: "DIRECTORY_STORAGE_UNAVAILABLE",
        message: "The server directory is temporarily unavailable.",
      }, 503);
    }
    if (snapshot === null) {
      return json({
        error: "DIRECTORY_UNAVAILABLE",
        message: "The server directory has no successful snapshot yet.",
      }, 503);
    }

    const response: PSServerDirectoryResponse = {
      ...snapshot,
      servers: filterAndSortServers(snapshot.servers, query),
    };

    return json(response, 200, "public, max-age=10, stale-if-error=60");
  };
}
