import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";

export type MatchmakingRegion =
  | "europe" | "north_america" | "south_america" | "asia"
  | "oceania" | "middle_east" | "africa";

export interface EnqueueMatchmakingTicketCommand {
  accountId: string;
  requestId: string;
  region: MatchmakingRegion;
  playlist: string;
  buildId: string;
}

export interface MatchmakingTicket {
  ticketId: string;
  requestId: string;
  accountId: string;
  region: MatchmakingRegion;
  playlist: string;
  buildId: string;
  status: "waiting" | "matched" | "cancelled" | "expired";
  matchId: string | null;
  createdAt: string;
  expiresAt: string;
}

export type EnqueueMatchmakingTicketResult =
  | { status: "created" | "existing"; ticket: MatchmakingTicket }
  | { status: "already_queued"; ticket: MatchmakingTicket }
  | { status: "already_in_match"; matchId: string; matchStatus: "allocation_pending" | "allocated" | "in_progress" }
  | { status: "request_conflict" };

const ACCOUNT = /^[A-Za-z0-9._:-]{1,256}$/;
const REQUEST = /^[A-Za-z0-9._:-]{1,128}$/;
const PLAYLIST = /^[A-Za-z0-9._-]{1,64}$/;
const BUILD = /^[A-Za-z0-9._+-]{1,128}$/;
const REGIONS = new Set<MatchmakingRegion>([
  "europe", "north_america", "south_america", "asia", "oceania", "middle_east", "africa",
]);

function mapTicket(row: {
  ticket_id: string; request_id: string; account_id: string; region: MatchmakingRegion;
  playlist: string; build_id: string; status: MatchmakingTicket["status"];
  match_id: string | null; created_at: Date | string; expires_at: Date | string;
}): MatchmakingTicket {
  return {
    ticketId: row.ticket_id,
    requestId: row.request_id,
    accountId: row.account_id,
    region: row.region,
    playlist: row.playlist,
    buildId: row.build_id,
    status: row.status,
    matchId: row.match_id,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: new Date(row.expires_at).toISOString(),
  };
}

function validCommand(command: EnqueueMatchmakingTicketCommand): boolean {
  return ACCOUNT.test(command.accountId) && REQUEST.test(command.requestId) &&
    REGIONS.has(command.region) && command.playlist === "containment" && PLAYLIST.test(command.playlist) && BUILD.test(command.buildId);
}

/** Durable queue intake. Match formation remains a separate trusted worker responsibility. */
export class PostgresMatchmakingTicketStore {
  constructor(private readonly pool: Pool, private readonly ticketLifetimeSeconds = 180) {
    if (!Number.isSafeInteger(ticketLifetimeSeconds) ||
        ticketLifetimeSeconds < 30 || ticketLifetimeSeconds > 900) {
      throw new TypeError("ticketLifetimeSeconds must be from 30 to 900.");
    }
  }

  async enqueue(command: EnqueueMatchmakingTicketCommand): Promise<EnqueueMatchmakingTicketResult> {
    if (!validCommand(command)) throw new TypeError("Invalid matchmaking ticket command.");
    const client: PoolClient = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["matchmaking-account:" + command.accountId],
      );
      await client.query(
        "UPDATE matchmaking_tickets SET status = 'expired', updated_at = clock_timestamp() " +
        "WHERE account_id = $1 AND status = 'waiting' AND expires_at <= clock_timestamp()",
        [command.accountId],
      );
      const prior = await client.query<{
        ticket_id: string; request_id: string; account_id: string; region: MatchmakingRegion;
        playlist: string; build_id: string; status: MatchmakingTicket["status"];
        match_id: string | null; created_at: Date; expires_at: Date;
      }>(
        "SELECT ticket_id, request_id, account_id, region, playlist, build_id, status, match_id, created_at, expires_at " +
        "FROM matchmaking_tickets WHERE account_id = $1 AND request_id = $2",
        [command.accountId, command.requestId],
      );
      const previous = prior.rows[0];
      if (previous) {
        const same = previous.region === command.region &&
          previous.playlist === command.playlist && previous.build_id === command.buildId;
        await client.query("COMMIT");
        open = false;
        return same
          ? { status: "existing", ticket: mapTicket(previous) }
          : { status: "request_conflict" };
      }
      const assignedMatch = await client.query<{
        match_id: string; status: "allocation_pending" | "allocated" | "in_progress";
      }>(
        "SELECT m.match_id, m.status FROM matchmaking_match_players AS player " +
        "INNER JOIN matchmaking_matches AS m ON m.match_id = player.match_id " +
        "WHERE player.account_id = $1 AND (" +
        "(m.status IN ('allocation_pending', 'allocated') AND m.allocation_expires_at > clock_timestamp()) " +
        "OR (m.status = 'in_progress' AND m.lease_expires_at > clock_timestamp())) " +
        "ORDER BY m.created_at DESC LIMIT 1",
        [command.accountId],
      );
      if (assignedMatch.rows[0]) {
        await client.query("COMMIT");
        open = false;
        return {
          status: "already_in_match",
          matchId: assignedMatch.rows[0].match_id,
          matchStatus: assignedMatch.rows[0].status,
        };
      }
      const active = await client.query<{
        ticket_id: string; request_id: string; account_id: string; region: MatchmakingRegion;
        playlist: string; build_id: string; status: MatchmakingTicket["status"];
        match_id: string | null; created_at: Date; expires_at: Date;
      }>(
        "SELECT ticket_id, request_id, account_id, region, playlist, build_id, status, match_id, created_at, expires_at " +
        "FROM matchmaking_tickets WHERE account_id = $1 AND status = 'waiting' " +
        "AND expires_at > clock_timestamp() LIMIT 1",
        [command.accountId],
      );
      if (active.rows[0]) {
        await client.query("COMMIT");
        open = false;
        return { status: "already_queued", ticket: mapTicket(active.rows[0]) };
      }
      while (true) {
        const inserted = await client.query<{
          ticket_id: string; request_id: string; account_id: string; region: MatchmakingRegion;
          playlist: string; build_id: string; status: MatchmakingTicket["status"];
          match_id: string | null; created_at: Date; expires_at: Date;
        }>(
          "INSERT INTO matchmaking_tickets " +
          "(ticket_id, account_id, request_id, region, playlist, build_id, created_at, expires_at) " +
          "VALUES ($1::uuid, $2, $3, $4, $5, $6, statement_timestamp(), " +
          "statement_timestamp() + ($7 * INTERVAL '1 second')) " +
          "ON CONFLICT (account_id) WHERE status = 'waiting' DO NOTHING " +
          "RETURNING ticket_id, request_id, account_id, region, playlist, build_id, status, match_id, created_at, expires_at",
          [randomUUID(), command.accountId, command.requestId, command.region,
            command.playlist, command.buildId, this.ticketLifetimeSeconds],
        );
        if (inserted.rows[0]) {
          await client.query("COMMIT");
          open = false;
          return { status: "created", ticket: mapTicket(inserted.rows[0]) };
        }

        // A waiting ticket may expire after the earlier cleanup and active-ticket lookup.
        // Resolve the partial-index conflict by expiring it and checking for a live ticket.
        await client.query(
          "UPDATE matchmaking_tickets SET status = 'expired', updated_at = clock_timestamp() " +
          "WHERE account_id = $1 AND status = 'waiting' AND expires_at <= clock_timestamp()",
          [command.accountId],
        );
        const racedActive = await client.query<{
          ticket_id: string; request_id: string; account_id: string; region: MatchmakingRegion;
          playlist: string; build_id: string; status: MatchmakingTicket["status"];
          match_id: string | null; created_at: Date; expires_at: Date;
        }>(
          "SELECT ticket_id, request_id, account_id, region, playlist, build_id, status, match_id, created_at, expires_at " +
          "FROM matchmaking_tickets WHERE account_id = $1 AND status = 'waiting' " +
          "AND expires_at > clock_timestamp() LIMIT 1",
          [command.accountId],
        );
        if (racedActive.rows[0]) {
          await client.query("COMMIT");
          open = false;
          return { status: "already_queued", ticket: mapTicket(racedActive.rows[0]) };
        }
      }
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async findCurrent(accountId: string): Promise<MatchmakingTicket | null> {
    if (!ACCOUNT.test(accountId)) throw new TypeError("Invalid account ID.");
    await this.pool.query(
      "UPDATE matchmaking_tickets SET status = 'expired', updated_at = clock_timestamp() " +
      "WHERE account_id = $1 AND status = 'waiting' AND expires_at <= clock_timestamp()",
      [accountId],
    );
    const result = await this.pool.query<{
      ticket_id: string; request_id: string; account_id: string; region: MatchmakingRegion;
      playlist: string; build_id: string; status: MatchmakingTicket["status"];
      match_id: string | null; created_at: Date; expires_at: Date;
    }>(
      "SELECT ticket.ticket_id, ticket.request_id, ticket.account_id, ticket.region, ticket.playlist, " +
      "ticket.build_id, ticket.status, ticket.match_id, ticket.created_at, ticket.expires_at " +
      "FROM matchmaking_tickets AS ticket WHERE ticket.account_id = $1 AND (" +
      "(ticket.status = 'waiting' AND ticket.expires_at > clock_timestamp()) OR " +
      "(ticket.status = 'matched' AND EXISTS (" +
      "SELECT 1 FROM matchmaking_matches AS match_record WHERE match_record.match_id = ticket.match_id::uuid " +
      "AND ((match_record.status IN ('allocation_pending', 'allocated') " +
      "AND match_record.allocation_expires_at > clock_timestamp()) " +
      "OR (match_record.status = 'in_progress' AND match_record.lease_expires_at > clock_timestamp()))))) " +
      "ORDER BY ticket.created_at DESC LIMIT 1",
      [accountId],
    );
    return result.rows[0] ? mapTicket(result.rows[0]) : null;
  }

  async cancel(accountId: string): Promise<"cancelled" | "not_waiting" | "not_found"> {
    if (!ACCOUNT.test(accountId)) throw new TypeError("Invalid account ID.");
    const client: PoolClient = await this.pool.connect();
    let open = false;
    try {
      await client.query("BEGIN");
      open = true;
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        ["matchmaking-account:" + accountId],
      );
      await client.query(
        "UPDATE matchmaking_tickets SET status = 'expired', updated_at = clock_timestamp() " +
        "WHERE account_id = $1 AND status = 'waiting' AND expires_at <= clock_timestamp()",
        [accountId],
      );
      const current = await client.query<{ ticket_id: string; status: MatchmakingTicket["status"] }>(
        "SELECT ticket_id, status FROM matchmaking_tickets " +
        "WHERE account_id = $1 AND status IN ('waiting', 'matched') " +
        "ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
        [accountId],
      );
      const ticket = current.rows[0];
      if (!ticket) {
        await client.query("COMMIT");
        open = false;
        return "not_found";
      }
      if (ticket.status !== "waiting") {
        await client.query("COMMIT");
        open = false;
        return "not_waiting";
      }
      const cancelled = await client.query(
        "UPDATE matchmaking_tickets SET status = 'cancelled', updated_at = clock_timestamp() " +
        "WHERE ticket_id = $1::uuid AND status = 'waiting' AND expires_at > clock_timestamp()",
        [ticket.ticket_id],
      );
      if (cancelled.rowCount !== 1) {
        // The ticket may expire after the cleanup statement but before cancellation.
        // Persist that boundary transition instead of leaving an expired row as waiting.
        await client.query(
          "UPDATE matchmaking_tickets SET status = 'expired', updated_at = clock_timestamp() " +
          "WHERE ticket_id = $1::uuid AND status = 'waiting' AND expires_at <= clock_timestamp()",
          [ticket.ticket_id],
        );
      }
      await client.query("COMMIT");
      open = false;
      return cancelled.rowCount === 1 ? "cancelled" : "not_found";
    } catch (error) {
      if (open) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
