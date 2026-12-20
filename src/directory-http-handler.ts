import type { PSRegion, PSServerDirectoryQuery } from "./contracts.js";
import { filterAndSortServers } from "./directory.js";
import type { CommunityDirectoryService } from "./directory-service.js";

const REGIONS = new Set<PSRegion>([
  "europe", "north_america", "south_america", "asia",
  "oceania", "middle_east", "africa", "unknown",
]);
const SORTS = new Set(["players_desc", "players_asc", "name_asc"]);

function error(code: string, status: number): Response {
  return new Response(JSON.stringify({ error: code }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      pragma: "no-cache",
      "x-content-type-options": "nosniff",
    },
  });
}

function booleanParameter(params: URLSearchParams, key: string): boolean | undefined {
  const value = params.get(key);
  if (value === null) return undefined;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new TypeError(`${key} must be true or false.`);
}

function parseQuery(params: URLSearchParams): PSServerDirectoryQuery {
  const allowed = new Set(["region", "gameMode", "map", "hideEmpty", "hideFull", "minFreeSlots", "sort"]);
  for (const key of params.keys()) {
    if (!allowed.has(key)) throw new TypeError("Unknown directory query parameter.");
    if (params.getAll(key).length !== 1) throw new TypeError("Duplicate directory query parameter.");
  }
  const query: PSServerDirectoryQuery = {};
  const region = params.get("region");
  if (region !== null) {
    if (!REGIONS.has(region as PSRegion)) throw new TypeError("region is not supported.");
    query.region = region as PSRegion;
  }
  for (const key of ["gameMode", "map"] as const) {
    const value = params.get(key);
    if (value !== null) {
      if (value.length < 1 || value.length > 96 || value.trim() !== value ||
          /[\u0000-\u001f\u007f]/.test(value)) throw new TypeError(`${key} is invalid.`);
      query[key] = value;
    }
  }
  const hideEmpty = booleanParameter(params, "hideEmpty");
  const hideFull = booleanParameter(params, "hideFull");
  if (hideEmpty !== undefined) query.hideEmpty = hideEmpty;
  if (hideFull !== undefined) query.hideFull = hideFull;
  const minFreeSlots = params.get("minFreeSlots");
  if (minFreeSlots !== null) {
    if (!/^\d{1,3}$/.test(minFreeSlots) || Number(minFreeSlots) > 512) {
      throw new TypeError("minFreeSlots must be an integer from 0 to 512.");
    }
    query.minFreeSlots = Number(minFreeSlots);
  }
  const sort = params.get("sort");
  if (sort !== null) {
    if (!SORTS.has(sort)) throw new TypeError("sort is not supported.");
    query.sort = sort as NonNullable<PSServerDirectoryQuery["sort"]>;
  }
  return query;
}

export function createCommunityDirectoryHttpHandler(dependencies: {
  service: CommunityDirectoryService;
  refreshBeforeRead?: boolean;
}) {
  return async function handleCommunityDirectory(request: Request): Promise<Response> {
    if (request.method !== "GET") {
      const response = error("METHOD_NOT_ALLOWED", 405);
      response.headers.set("allow", "GET");
      return response;
    }
    const url = new URL(request.url);
    let query: PSServerDirectoryQuery;
    try { query = parseQuery(url.searchParams); }
    catch { return error("INVALID_QUERY", 400); }
    try {
      const snapshot = dependencies.refreshBeforeRead
        ? await dependencies.service.refreshIfDue()
        : await dependencies.service.getSnapshot();
      const servers = filterAndSortServers(snapshot.servers, query);
      return new Response(JSON.stringify({ ...snapshot, servers }), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          pragma: "no-cache",
          "x-content-type-options": "nosniff",
        },
      });
    } catch {
      return error("DIRECTORY_UNAVAILABLE", 503);
    }
  };
}
