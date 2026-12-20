import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ProvisioningSpec } from "./postgres-provider-provisioning-store.js";

export interface CapacityPlannerConfig {
  region: ProvisioningSpec["region"];
  buildId: string;
  spec: ProvisioningSpec;
  maxServersGlobal: number;
  maxServersPerRegion: number;
  maxProvisioningIntentsPerMinuteGlobal: number;
  maxProvisioningIntentsPerMinuteRegion: number;
  heartbeatMaxAgeSeconds: number;
}

export type CapacityPlanResult =
  | { status: "provisioning_intent_created"; operationId: string; demandMatches: number; readyServers: number; warmingServers: number; inFlightIntents: number; fleetServers: number }
  | { status: "capacity_sufficient"; demandMatches: number; readyServers: number; warmingServers: number; inFlightIntents: number; fleetServers: number }
  | { status: "fleet_limit_reached"; demandMatches: number; readyServers: number; warmingServers: number; inFlightIntents: number; fleetServers: number }
  | { status: "provisioning_rate_limited"; demandMatches: number; readyServers: number; warmingServers: number; inFlightIntents: number; fleetServers: number; globalIntentsLastMinute: number; regionIntentsLastMinute: number }
  | { status: "no_queue_demand" };

const REGIONS = new Set(["europe", "north_america", "south_america", "asia", "oceania", "middle_east", "africa"]);
const IDENTIFIER = /^[A-Za-z0-9._+-]{1,128}$/;

function validate(config: CapacityPlannerConfig): void {
  if (!config || !config.spec || !REGIONS.has(config.region) || config.spec.region !== config.region ||
      !IDENTIFIER.test(config.buildId) || config.spec.buildId !== config.buildId ||
      !Number.isSafeInteger(config.spec.gamePort) || config.spec.gamePort < 1 || config.spec.gamePort > 65535 ||
      !Number.isSafeInteger(config.spec.maxPlayers) || config.spec.maxPlayers < 10 || config.spec.maxPlayers > 256 ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(config.spec.machineType) ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(config.spec.imageId) ||
      !Number.isSafeInteger(config.maxServersGlobal) || config.maxServersGlobal < 1 || config.maxServersGlobal > 1000 ||
      !Number.isSafeInteger(config.maxServersPerRegion) || config.maxServersPerRegion < 1 ||
      config.maxServersPerRegion > config.maxServersGlobal ||
      !Number.isSafeInteger(config.maxProvisioningIntentsPerMinuteGlobal) || config.maxProvisioningIntentsPerMinuteGlobal < 1 || config.maxProvisioningIntentsPerMinuteGlobal > 60 ||
      !Number.isSafeInteger(config.maxProvisioningIntentsPerMinuteRegion) || config.maxProvisioningIntentsPerMinuteRegion < 1 || config.maxProvisioningIntentsPerMinuteRegion > config.maxProvisioningIntentsPerMinuteGlobal ||
      !Number.isSafeInteger(config.heartbeatMaxAgeSeconds) ||
      config.heartbeatMaxAgeSeconds < 5 || config.heartbeatMaxAgeSeconds > 3600) {
    throw new TypeError("Capacity planner configuration is invalid or outside safe bounds.");
  }
}

/**
 * Creates at most one durable provisioning intent per call. All limits and
 * machine/image choices are trusted operator configuration, never ticket input.
 * This planner does not call a provider or create a paid resource.
 */
export class PostgresCapacityPlanner {
  constructor(private readonly pool: Pool, private readonly config: CapacityPlannerConfig) {
    if (!pool) throw new TypeError("A PostgreSQL pool is required.");
    validate(config);
  }

  async planOne(): Promise<CapacityPlanResult> {
    const client: PoolClient = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      // A global transaction lock serializes all planner instances and regions,
      // so concurrent matchmaking workers cannot overshoot the fleet caps.
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('psz:global-capacity-planner', 0))",
      );

      const demand = await client.query<{
        waiting_tickets: number;
        pending_matches: number;
      }>(
        "SELECT " +
        "(SELECT COUNT(*)::int FROM matchmaking_tickets WHERE status = 'waiting' " +
        "AND playlist = 'mutation-wars' AND region = $1 AND build_id = $2 " +
        "AND expires_at > clock_timestamp()) AS waiting_tickets, " +
        "(SELECT COUNT(*)::int FROM matchmaking_matches AS pending_match WHERE pending_match.status = 'allocation_pending' " +
        "AND pending_match.region = $1 AND pending_match.build_id = $2 AND pending_match.allocation_expires_at > clock_timestamp() " +
        "AND NOT EXISTS (SELECT 1 FROM match_allocations AS allocation " +
        "WHERE allocation.match_id = pending_match.match_id::text AND allocation.status = 'allocated' " +
        "AND allocation.expires_at > clock_timestamp())) AS pending_matches",
        [this.config.region, this.config.buildId],
      );
      const waitingTickets = demand.rows[0]?.waiting_tickets ?? 0;
      const pendingMatches = demand.rows[0]?.pending_matches ?? 0;
      const demandMatches = Math.floor(waitingTickets / 10) + pendingMatches;
      if (demandMatches === 0) {
        await client.query("COMMIT");
        open = false;
        return { status: "no_queue_demand" };
      }

      const inventory = await client.query<{
        ready_servers: number;
        warming_servers: number;
        fleet_servers: number;
        region_servers: number;
        global_intents: number;
        in_flight_intents: number;
        region_intents: number;
      }>(
        "SELECT " +
        "(SELECT COUNT(*)::int FROM server_instances WHERE region = $1 AND build_id = $2 " +
        "AND status = 'ready' AND current_players = 0 AND max_players >= 10 " +
        "AND last_heartbeat_at > clock_timestamp() - ($3 * INTERVAL '1 second') " +
        "AND NOT EXISTS (SELECT 1 FROM matchmaking_matches AS active_match " +
        "WHERE active_match.server_instance_id = server_instances.server_instance_id " +
        "AND active_match.status IN ('allocated', 'in_progress'))) AS ready_servers, " +
        "(SELECT COUNT(*)::int FROM server_instances WHERE region = $1 AND build_id = $2 " +
        "AND status IN ('provisioning', 'starting') AND max_players >= 10) AS warming_servers, " +
        "(SELECT COUNT(*)::int FROM server_instances WHERE status <> 'terminated') AS fleet_servers, " +
        "(SELECT COUNT(*)::int FROM server_instances WHERE region = $1 AND status <> 'terminated') AS region_servers, " +
        "(SELECT COUNT(*)::int FROM provider_provisioning_operations AS operation " +
        "WHERE operation.status IN ('pending', 'resource_created', 'registration_pending', 'dead_letter') " +
        "AND NOT EXISTS (SELECT 1 FROM server_instances AS registered_server " +
        "WHERE registered_server.provider_server_id = operation.provider_server_id)) AS global_intents, " +
        "(SELECT COUNT(*)::int FROM provider_provisioning_operations AS operation " +
        "WHERE operation.status IN ('pending', 'resource_created', 'registration_pending', 'dead_letter') " +
        "AND operation.region = $1 AND operation.build_id = $2 " +
        "AND NOT EXISTS (SELECT 1 FROM server_instances AS registered_server " +
        "WHERE registered_server.provider_server_id = operation.provider_server_id)) AS in_flight_intents, " +
        "(SELECT COUNT(*)::int FROM provider_provisioning_operations AS operation " +
        "WHERE operation.status IN ('pending', 'resource_created', 'registration_pending', 'dead_letter') " +
        "AND operation.region = $1 " +
        "AND NOT EXISTS (SELECT 1 FROM server_instances AS registered_server " +
        "WHERE registered_server.provider_server_id = operation.provider_server_id)) AS region_intents",
        [this.config.region, this.config.buildId, this.config.heartbeatMaxAgeSeconds],
      );
      const row = inventory.rows[0]!;
      const readyServers = row.ready_servers;
      const warmingServers = row.warming_servers;
      const inFlightIntents = row.in_flight_intents;
      const fleetServers = row.fleet_servers + row.global_intents;
      const regionFleet = row.region_servers + row.region_intents;

      if (readyServers + warmingServers + inFlightIntents >= demandMatches) {
        await client.query("COMMIT");
        open = false;
        return { status: "capacity_sufficient", demandMatches, readyServers, warmingServers, inFlightIntents, fleetServers };
      }
      if (fleetServers >= this.config.maxServersGlobal || regionFleet >= this.config.maxServersPerRegion) {
        await client.query("COMMIT");
        open = false;
        return { status: "fleet_limit_reached", demandMatches, readyServers, warmingServers, inFlightIntents, fleetServers };
      }

      // The global planner lock serializes this rolling-window check across all regions/workers.
      // Count every newly-created intent, including failed/dead-letter ones: retries reuse the
      // same durable intent and must not bypass the creation-rate guard.
      const rate = await client.query<{
        global_intents_last_minute: number;
        region_intents_last_minute: number;
      }>(
        "SELECT " +
        "(SELECT COUNT(*)::int FROM provider_provisioning_operations " +
        "WHERE created_at > clock_timestamp() - INTERVAL '1 minute') AS global_intents_last_minute, " +
        "(SELECT COUNT(*)::int FROM provider_provisioning_operations " +
        "WHERE region = $1 AND created_at > clock_timestamp() - INTERVAL '1 minute') AS region_intents_last_minute",
        [this.config.region],
      );
      const globalIntentsLastMinute = rate.rows[0]?.global_intents_last_minute ?? 0;
      const regionIntentsLastMinute = rate.rows[0]?.region_intents_last_minute ?? 0;
      if (globalIntentsLastMinute >= this.config.maxProvisioningIntentsPerMinuteGlobal ||
          regionIntentsLastMinute >= this.config.maxProvisioningIntentsPerMinuteRegion) {
        await client.query("COMMIT");
        open = false;
        return {
          status: "provisioning_rate_limited", demandMatches, readyServers, warmingServers,
          inFlightIntents, fleetServers, globalIntentsLastMinute, regionIntentsLastMinute,
        };
      }

      const operationId = randomUUID();
      const idempotencyKey = randomUUID();
      await client.query(
        "INSERT INTO provider_provisioning_operations " +
        "(operation_id, idempotency_key, immutable_spec, region, build_id, game_port, max_players) " +
        "VALUES ($1::uuid, $2::uuid, $3::jsonb, $4, $5, $6, $7)",
        [operationId, idempotencyKey, JSON.stringify(this.config.spec), this.config.region,
          this.config.buildId, this.config.spec.gamePort, this.config.spec.maxPlayers],
      );
      await client.query("COMMIT");
      open = false;
      return { status: "provisioning_intent_created", operationId, demandMatches, readyServers,
        warmingServers, inFlightIntents, fleetServers: fleetServers + 1 };
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
