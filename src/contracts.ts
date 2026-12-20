/**
 * Plague-Strike Zombie — Server Directory contracts.
 *
 * These are internal API contracts. They are not a copy of Valve's
 * Web API response schema; external Steam data must be adapted separately.
 */

export type PSRegion =
  | "europe"
  | "north_america"
  | "south_america"
  | "asia"
  | "oceania"
  | "middle_east"
  | "africa"
  | "unknown";

export interface PSServer {
  /** Stable, provider-neutral community server identifier (opaque to clients). */
  serverId: string;
  name: string;
  address: string;
  gamePort: number;
  queryPort: number | null;
  map: string;
  gameMode: string;
  version: string;
  players: number;
  maxPlayers: number;
  passwordProtected: boolean;
  region: PSRegion;
  tags: string[];
  /** Unix timestamp in milliseconds, when this record was last refreshed. */
  lastSeenAt: number;
}

export interface PSServerDirectoryResponse {
  schemaVersion: 1;
  generatedAt: number;
  stale: boolean;
  truncated: boolean;
  servers: PSServer[];
}

export interface PSServerDirectoryQuery {
  region?: PSRegion;
  gameMode?: string;
  map?: string;
  hideEmpty?: boolean;
  hideFull?: boolean;
  minFreeSlots?: number;
  sort?: "players_desc" | "players_asc" | "name_asc";
}

export interface PSDirectoryStatus {
  available: boolean;
  lastSuccessfulUpdate: number | null;
  stale: boolean;
  truncated: boolean;
}

export type PSDirectoryErrorCode =
  | "UPSTREAM_UNAVAILABLE"
  | "UPSTREAM_INVALID_RESPONSE"
  | "CONFIGURATION_ERROR"
  | "RATE_LIMITED";

export interface PSDirectoryError {
  code: PSDirectoryErrorCode;
  message: string;
  retryable: boolean;
}
