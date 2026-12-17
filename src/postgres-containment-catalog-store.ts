import type { Pool, PoolClient } from "pg";

export type ContainmentCatalogCategory = "hero" | "ability" | "item" | "map" | "creep" | "neutral_camp" | "boss";
export interface ContainmentCatalogEntry {
  category: ContainmentCatalogCategory;
  entityId: string;
  definition: Record<string, unknown>;
}
export interface PublishedContainmentCatalog {
  catalogReleaseId: string;
  playlist: "containment";
  version: number;
  entries: ContainmentCatalogEntry[];
}
export type CatalogAssignmentResult = "assigned" | "already_assigned" | "match_not_open" | "release_not_published";
export type HeroPickResult = "selected" | "already_selected" | "player_already_selected" |
  "hero_already_selected" | "match_not_open" | "catalog_not_assigned" | "hero_unavailable";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ENTITY_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function requireUuid(value: string, field: string): void {
  if (!UUID.test(value)) throw new TypeError(field + " must be a UUID.");
}

function validateCatalog(entries: ContainmentCatalogEntry[]): void {
  const grouped = new Map<ContainmentCatalogCategory, Map<string, Record<string, unknown>>>();
  for (const entry of entries) {
    if (!ENTITY_ID.test(entry.entityId) || !isRecord(entry.definition)) throw new TypeError("Invalid catalog entry.");
    const category = grouped.get(entry.category) ?? new Map<string, Record<string, unknown>>();
    if (category.has(entry.entityId)) throw new TypeError("Duplicate catalog entry.");
    category.set(entry.entityId, entry.definition);
    grouped.set(entry.category, category);
  }
  const maps = grouped.get("map");
  if (maps?.size !== 1) throw new TypeError("A published release must contain exactly one map.");
  const topology = maps.values().next().value?.topology;
  if (!isRecord(topology)) throw new TypeError("Map topology is required.");
  const keys = ["bases", "lanes", "jungleZones", "neutralCamps", "bossEncounters"] as const;
  for (const key of keys) {
    const values = topology[key];
    if (!Array.isArray(values) || values.some(item => !isRecord(item) || typeof item.id !== "string" || !ENTITY_ID.test(item.id))) {
      throw new TypeError("Map topology " + key + " must contain stable IDs.");
    }
    const ids = values.map(item => (item as {id:string}).id);
    if (new Set(ids).size !== ids.length) throw new TypeError("Map topology IDs must be unique within each group.");
  }
  if ((topology.bases as unknown[]).length !== 2) throw new TypeError("Map topology requires exactly two bases.");
  if ((topology.lanes as unknown[]).length !== 3) throw new TypeError("Map topology requires exactly three lanes.");
  if (!(topology.jungleZones as unknown[]).length || !(topology.neutralCamps as unknown[]).length ||
      !(topology.bossEncounters as unknown[]).length) {
    throw new TypeError("Map topology must define jungle zones, neutral camps and a boss encounter.");
  }

  const heroes = grouped.get("hero");
  const abilities = grouped.get("ability");
  if (!heroes?.size || !abilities?.size) throw new TypeError("A published release requires heroes and abilities.");
  for (const [heroId, definition] of heroes) {
    const ids = definition.abilityIds;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !abilities.has(id))) {
      throw new TypeError("Hero " + heroId + " must reference abilities in this release.");
    }
  }

  const items = grouped.get("item");
  if (!items?.size) throw new TypeError("A published release requires item definitions.");
  const edges = new Map<string, string[]>();
  for (const [itemId, definition] of items) {
    const recipe = definition.recipe;
    if (recipe === undefined) continue;
    if (!isRecord(recipe) || !Array.isArray(recipe.components) || !recipe.components.length) {
      throw new TypeError("Item " + itemId + " has an invalid recipe.");
    }
    if (recipe.currencyCost !== undefined &&
        (!Number.isSafeInteger(recipe.currencyCost) || (recipe.currencyCost as number) < 0)) {
      throw new TypeError("Item recipe currencyCost must be a non-negative integer.");
    }
    const components: string[] = [];
    for (const component of recipe.components) {
      if (!isRecord(component) || typeof component.itemId !== "string" || !items.has(component.itemId) ||
          !Number.isSafeInteger(component.quantity) || (component.quantity as number) < 1) {
        throw new TypeError("Item " + itemId + " has an invalid recipe component.");
      }
      components.push(component.itemId);
    }
    edges.set(itemId, components);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new TypeError("Item recipe graph contains a cycle.");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const component of edges.get(id) ?? []) visit(component);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of items.keys()) visit(id);
}

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let open = false;
  try {
    await client.query("BEGIN"); open = true;
    const result = await work(client);
    await client.query("COMMIT"); open = false;
    return result;
  } catch (error) {
    if (open) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

/** Stores catalogs and picks only; all match simulation remains on the Dedicated Server. */
export class PostgresContainmentCatalogStore {
  constructor(private readonly pool: Pool) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
  }

  async createDraftRelease(version: number): Promise<string> {
    if (!Number.isSafeInteger(version) || version < 1) throw new TypeError("Catalog version must be positive.");
    const result = await this.pool.query<{catalog_release_id:string}>(
      "INSERT INTO game_catalog_releases (playlist, version) VALUES ('containment', $1) RETURNING catalog_release_id",
      [version],
    );
    return result.rows[0]!.catalog_release_id;
  }

  async upsertDraftEntry(input: {
    catalogReleaseId: string; category: ContainmentCatalogCategory;
    entityId: string; definition: Record<string, unknown>;
  }): Promise<void> {
    requireUuid(input.catalogReleaseId, "catalogReleaseId");
    if (!ENTITY_ID.test(input.entityId) || !isRecord(input.definition)) throw new TypeError("Invalid catalog entry.");
    await this.pool.query(
      "INSERT INTO game_catalog_entries (catalog_release_id, category, entity_id, definition) VALUES ($1::uuid, $2, $3, $4::jsonb) " +
      "ON CONFLICT (catalog_release_id, category, entity_id) DO UPDATE SET definition = EXCLUDED.definition",
      [input.catalogReleaseId, input.category, input.entityId, JSON.stringify(input.definition)],
    );
  }

  async publishDraftRelease(catalogReleaseId: string): Promise<void> {
    requireUuid(catalogReleaseId, "catalogReleaseId");
    await transaction(this.pool, async client => {
      const release = await client.query<{state:string}>(
        "SELECT state FROM game_catalog_releases WHERE catalog_release_id = $1::uuid FOR UPDATE", [catalogReleaseId],
      );
      if (release.rows[0]?.state !== "draft") throw new Error("Catalog release is not a draft.");
      const rows = await client.query<{category:ContainmentCatalogCategory;entity_id:string;definition:Record<string,unknown>}>(
        "SELECT category, entity_id, definition FROM game_catalog_entries WHERE catalog_release_id = $1::uuid ORDER BY category, entity_id",
        [catalogReleaseId],
      );
      validateCatalog(rows.rows.map(row => ({category:row.category,entityId:row.entity_id,definition:row.definition})));
      await client.query(
        "UPDATE game_catalog_releases SET state = 'published', published_at = clock_timestamp() WHERE catalog_release_id = $1::uuid",
        [catalogReleaseId],
      );
    });
  }

  async assignPublishedCatalogToMatch(matchId: string, catalogReleaseId: string): Promise<CatalogAssignmentResult> {
    requireUuid(matchId, "matchId"); requireUuid(catalogReleaseId, "catalogReleaseId");
    return transaction(this.pool, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["psz:containment:match:" + matchId]);
      const match = await client.query<{status:string}>(
        "SELECT status FROM matchmaking_matches WHERE match_id = $1::uuid FOR UPDATE", [matchId],
      );
      if (!match.rows[0] || !["allocation_pending","allocated"].includes(match.rows[0].status)) return "match_not_open";
      const release = await client.query<{state:string}>(
        "SELECT state FROM game_catalog_releases WHERE catalog_release_id = $1::uuid", [catalogReleaseId],
      );
      if (release.rows[0]?.state !== "published") return "release_not_published";
      const existing = await client.query<{catalog_release_id:string}>(
        "SELECT catalog_release_id FROM matchmaking_match_catalogs WHERE match_id = $1::uuid", [matchId],
      );
      if (existing.rows[0]) return existing.rows[0].catalog_release_id === catalogReleaseId ? "already_assigned" : "match_not_open";
      await client.query("INSERT INTO matchmaking_match_catalogs (match_id,catalog_release_id) VALUES ($1::uuid,$2::uuid)",
        [matchId,catalogReleaseId]);
      return "assigned";
    });
  }

  async pickHero(matchId: string, accountId: string, heroId: string): Promise<HeroPickResult> {
    requireUuid(matchId, "matchId");
    if (typeof accountId !== "string" || !accountId.trim() || accountId.length > 128 || !ENTITY_ID.test(heroId)) {
      throw new TypeError("Invalid hero pick identity.");
    }
    return transaction(this.pool, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["psz:containment:match:" + matchId]);
      const match = await client.query<{status:string}>(
        "SELECT status FROM matchmaking_matches WHERE match_id = $1::uuid FOR UPDATE", [matchId],
      );
      if (!match.rows[0] || !["allocation_pending","allocated"].includes(match.rows[0].status)) return "match_not_open";
      const catalog = await client.query<{catalog_release_id:string}>(
        "SELECT mc.catalog_release_id FROM matchmaking_match_catalogs mc JOIN game_catalog_releases r " +
        "ON r.catalog_release_id = mc.catalog_release_id WHERE mc.match_id = $1::uuid AND r.state IN ('published','retired')",
        [matchId],
      );
      const releaseId = catalog.rows[0]?.catalog_release_id;
      if (!releaseId) return "catalog_not_assigned";
      const roster = await client.query(
        "SELECT 1 FROM matchmaking_match_players WHERE match_id = $1::uuid AND account_id = $2", [matchId,accountId],
      );
      if (!roster.rowCount) return "match_not_open";
      const existing = await client.query<{hero_id:string}>(
        "SELECT hero_id FROM matchmaking_match_hero_picks WHERE match_id = $1::uuid AND account_id = $2", [matchId,accountId],
      );
      if (existing.rows[0]) return existing.rows[0].hero_id === heroId ? "already_selected" : "player_already_selected";
      const available = await client.query(
        "SELECT 1 FROM game_catalog_entries WHERE catalog_release_id = $1::uuid AND category = 'hero' AND entity_id = $2",
        [releaseId,heroId],
      );
      if (!available.rowCount) return "hero_unavailable";
      const taken = await client.query(
        "SELECT 1 FROM matchmaking_match_hero_picks WHERE match_id = $1::uuid AND hero_id = $2", [matchId,heroId],
      );
      if (taken.rowCount) return "hero_already_selected";
      await client.query(
        "INSERT INTO matchmaking_match_hero_picks (match_id,account_id,catalog_release_id,hero_id) VALUES ($1::uuid,$2,$3::uuid,$4)",
        [matchId,accountId,releaseId,heroId],
      );
      return "selected";
    });
  }

  async getPublishedCatalogForMatch(matchId: string): Promise<PublishedContainmentCatalog | null> {
    requireUuid(matchId, "matchId");
    const release = await this.pool.query<{catalog_release_id:string;playlist:"containment";version:number}>(
      "SELECT r.catalog_release_id,r.playlist,r.version FROM matchmaking_match_catalogs mc " +
      "JOIN game_catalog_releases r ON r.catalog_release_id = mc.catalog_release_id " +
      "WHERE mc.match_id = $1::uuid AND r.state IN ('published','retired')", [matchId],
    );
    const row = release.rows[0];
    if (!row) return null;
    const entries = await this.pool.query<{category:ContainmentCatalogCategory;entity_id:string;definition:Record<string,unknown>}>(
      "SELECT category,entity_id,definition FROM game_catalog_entries WHERE catalog_release_id = $1::uuid ORDER BY category,entity_id",
      [row.catalog_release_id],
    );
    return {catalogReleaseId:row.catalog_release_id,playlist:row.playlist,version:row.version,
      entries:entries.rows.map(entry=>({category:entry.category,entityId:entry.entity_id,definition:entry.definition}))};
  }
}
