import type {
  PSServer,
  PSRegion,
  PSServerDirectoryQuery,
} from "./contracts.js";

const REGIONS: readonly PSRegion[] = [
  "europe",
  "north_america",
  "south_america",
  "asia",
  "oceania",
  "middle_east",
  "africa",
  "unknown",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPort(value: unknown): value is number {
  return Number.isInteger(value) && typeof value === "number" &&
    value >= 1 && value <= 65535;
}

/**
 * Validates our own normalized server record.
 * This does not parse or assume Valve's undocumented upstream JSON schema.
 */
export function parsePSServer(value: unknown): PSServer {
  if (!isRecord(value)) {
    throw new TypeError("Server record must be an object.");
  }

  const {
    serverId,
    name,
    address,
    gamePort,
    queryPort,
    map,
    gameMode,
    version,
    players,
    maxPlayers,
    passwordProtected,
    region,
    tags,
    lastSeenAt,
  } = value;

  if (!isNonEmptyString(serverId) || serverId.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(serverId)) {
    throw new TypeError("Server serverId must be a non-empty opaque identifier of at most 128 safe characters.");
  }
  if (!isNonEmptyString(name) || !isNonEmptyString(address)) {
    throw new TypeError("Server name and address are required.");
  }
  if (!isPort(gamePort)) {
    throw new TypeError("Server gamePort must be an integer from 1 to 65535.");
  }
  if (queryPort !== null && !isPort(queryPort)) {
    throw new TypeError("Server queryPort must be null or an integer from 1 to 65535.");
  }
  if (
    typeof players !== "number" ||
    !Number.isInteger(players) ||
    typeof maxPlayers !== "number" ||
    !Number.isInteger(maxPlayers) ||
    players < 0 ||
    maxPlayers < 1 ||
    players > maxPlayers
  ) {
    throw new TypeError("Server player counts are invalid.");
  }
  if (typeof passwordProtected !== "boolean") {
    throw new TypeError("Server passwordProtected must be a boolean.");
  }
  if (typeof region !== "string" || !REGIONS.includes(region as PSRegion)) {
    throw new TypeError("Server region is not supported.");
  }
  if (!Array.isArray(tags) || !tags.every(isNonEmptyString)) {
    throw new TypeError("Server tags must be an array of non-empty strings.");
  }
  if (typeof lastSeenAt !== "number" || !Number.isFinite(lastSeenAt) || lastSeenAt < 0) {
    throw new TypeError("Server lastSeenAt must be a non-negative timestamp.");
  }
  if (
    typeof map !== "string" ||
    typeof gameMode !== "string" ||
    typeof version !== "string"
  ) {
    throw new TypeError("Server map, gameMode and version must be strings.");
  }

  return {
    serverId,
    name,
    address,
    gamePort,
    queryPort,
    map,
    gameMode,
    version,
    players,
    maxPlayers,
    passwordProtected,
    region: region as PSRegion,
    tags: [...tags],
    lastSeenAt,
  };
}

/** Applies public server-browser filters and a deterministic sort. */
export function filterAndSortServers(
  servers: readonly PSServer[],
  query: PSServerDirectoryQuery = {},
): PSServer[] {
  if (
    query.minFreeSlots !== undefined &&
    (!Number.isInteger(query.minFreeSlots) || query.minFreeSlots < 0)
  ) {
    throw new TypeError("minFreeSlots must be a non-negative integer.");
  }

  const normalizedMap = query.map?.trim().toLocaleLowerCase();
  const normalizedMode = query.gameMode?.trim().toLocaleLowerCase();

  const result = servers.filter((server) => {
    if (query.region && server.region !== query.region) return false;
    if (normalizedMap && server.map.toLocaleLowerCase() !== normalizedMap) return false;
    if (normalizedMode && server.gameMode.toLocaleLowerCase() !== normalizedMode) return false;
    if (query.hideEmpty && server.players === 0) return false;
    if (query.hideFull && server.players >= server.maxPlayers) return false;
    if (
      query.minFreeSlots !== undefined &&
      server.maxPlayers - server.players < query.minFreeSlots
    ) return false;
    return true;
  });

  switch (query.sort ?? "players_desc") {
    case "players_desc":
      result.sort((a, b) => b.players - a.players || a.name.localeCompare(b.name) || a.serverId.localeCompare(b.serverId));
      break;
    case "players_asc":
      result.sort((a, b) => a.players - b.players || a.name.localeCompare(b.name) || a.serverId.localeCompare(b.serverId));
      break;
    case "name_asc":
      result.sort((a, b) => a.name.localeCompare(b.name) || a.serverId.localeCompare(b.serverId));
      break;
  }

  return result;
}
