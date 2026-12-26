import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { Pool } from "pg";
import { PostgresSteamAccountStore } from "../dist/postgres-steam-account-store.js";
import { PostgresPlayerInventoryStore } from "../dist/postgres-player-inventory-store.js";
import { createInventoryCommandHttpServer } from "../dist/inventory-command-http-server.js";
import { createPlayerInventoryCommandGateway } from "../dist/player-inventory-command-gateway.js";
import { createServiceRequestAuthenticator, createServiceRequestSigner } from "../dist/service-request-auth.js";
import { PostgresAccountIdentityLinkStore } from "../dist/postgres-account-identity-link-store.js";
import { PostgresSessionStore } from "../dist/postgres-session-store.js";
import { PostgresMatchmakingTicketStore } from "../dist/postgres-matchmaking-ticket-store.js";
import { PostgresMatchmakingMatchStore } from "../dist/postgres-matchmaking-match-store.js";
import { PostgresMatchAllocationStore } from "../dist/postgres-match-allocation-store.js";
import { PostgresAdmissionStore } from "../dist/postgres-admission-store.js";
import { PostgresMatchLifecycleStore } from "../dist/postgres-match-lifecycle-store.js";
import { PostgresServiceRequestNonceStore } from "../dist/postgres-service-request-nonce-store.js";
import { PostgresMobileAuthChallengeStore } from "../dist/postgres-mobile-auth-challenge-store.js";
import { PostgresSessionRateLimiter } from "../dist/postgres-session-rate-limiter.js";
import { PostgresSteamAuthRateLimiter } from "../dist/postgres-steam-auth-rate-limiter.js";
import { PostgresAccountLinkRateLimiter } from "../dist/postgres-account-link-rate-limiter.js";

import { PostgresProviderWorkerRegistry } from "../dist/postgres-provider-worker-registry.js";
import { PostgresProviderProvisioningStore } from "../dist/postgres-provider-provisioning-store.js";
import { PostgresProviderOperationStore } from "../dist/postgres-provider-operation-store.js";
import { PostgresServerRegistrationStore } from "../dist/postgres-server-registration-store.js";
import { PostgresDedicatedServerRegistry } from "../dist/dedicated-server-registry.js";
import { PostgresServerProcessBootstrapStore } from "../dist/postgres-server-process-bootstrap-store.js";
import {
  inspectMaintenance,
  runMaintenance,
  inspectDedicatedServerMaintenance,
  runDedicatedServerMaintenance,
  inspectExpiredMatchLeaseRecovery,
  runExpiredMatchLeaseRecovery,
} from "../dist/postgres-maintenance.js";

const adminUrl = process.env.PSZ_PRIVILEGE_TEST_ADMIN_URL?.trim();
const rolePassword = process.env.PSZ_CI_ROLE_PASSWORD?.trim();
if (!adminUrl || !rolePassword || !/^[a-f0-9]{48,128}$/i.test(rolePassword)) {
  throw new Error("PSZ_PRIVILEGE_TEST_ADMIN_URL and a hex PSZ_CI_ROLE_PASSWORD are required.");
}

const groups = [
  "psz_runtime_api",
  "psz_runtime_matchmaking_worker",
  "psz_runtime_provider_operation_worker",
  "psz_runtime_provisioning_worker",
  "psz_runtime_server_registration_worker",
  "psz_runtime_registration_backfill",
  "psz_runtime_process_bootstrap_worker",
  "psz_runtime_inventory_worker",
  "psz_runtime_maintenance",
];

const roles = [
  {
    login: "psz_ci_api",
    group: "psz_runtime_api",
    allow: {
      accounts: ["INSERT"],
      cosmetic_categories: ["SELECT"],
      cosmetic_definitions: ["SELECT"],
      account_platform_identities: ["SELECT", "INSERT", "DELETE"],
      account_identity_link_challenges: ["SELECT", "INSERT", "UPDATE", "DELETE"],
      account_identity_unlink_challenges: ["SELECT", "INSERT", "UPDATE", "DELETE"],
      account_identity_audit_events: ["INSERT"],
      account_sessions: ["SELECT", "INSERT", "UPDATE", "DELETE"],
      account_session_tokens: ["SELECT", "INSERT", "UPDATE"],
      account_link_rate_limit_buckets: ["SELECT", "INSERT", "UPDATE"],
      session_rate_limit_buckets: ["SELECT", "INSERT", "UPDATE"],
      steam_auth_rate_limit_buckets: ["SELECT", "INSERT", "UPDATE"],
      mobile_auth_challenges: ["SELECT", "INSERT", "UPDATE", "DELETE"],
      service_request_nonces: ["SELECT", "INSERT", "UPDATE"],
      server_instances: [],
      match_allocations: [],
      admission_reservations: [],
      consumed_admission_grants: ["INSERT"],
      matchmaking_tickets: ["SELECT", "INSERT", "UPDATE"],
      matchmaking_matches: ["SELECT", "UPDATE"],
      matchmaking_match_players: ["SELECT"],
      matchmaking_match_results: ["SELECT", "INSERT"],
      provider_operations: ["SELECT", "INSERT", "UPDATE"],
      provider_operation_admin_audit: ["INSERT"],
      provider_worker_instances: [],
      provider_provisioning_operations: ["SELECT", "UPDATE"],
      provider_provisioning_admin_audit: ["INSERT"],
      server_process_bootstrap_operations: ["SELECT"],
      server_registration_outbox: [],
    },
  },
  {
    login: "psz_ci_matchmaking",
    group: "psz_runtime_matchmaking_worker",
    allow: {
      matchmaking_tickets: ["SELECT", "UPDATE"],
      matchmaking_matches: ["SELECT", "INSERT", "UPDATE"],
      matchmaking_match_players: ["SELECT", "INSERT"],
      matchmaking_match_claim_requests: ["SELECT", "INSERT", "DELETE"],
      matchmaking_match_allocation_failures: ["SELECT", "INSERT"],
      match_allocations: ["SELECT", "INSERT", "UPDATE"],
      server_instances: [],
      provider_provisioning_operations: ["SELECT", "INSERT"],
    },
  },
  {
    login: "psz_ci_provider_ops",
    group: "psz_runtime_provider_operation_worker",
    allow: {
      provider_operations: [],
      provider_worker_instances: [],
    },
  },
  {
    login: "psz_ci_provisioning",
    group: "psz_runtime_provisioning_worker",
    allow: {
      provider_provisioning_operations: ["SELECT", "UPDATE"],
      server_registration_outbox: [],
    },
  },
  {
    login: "psz_ci_registration",
    group: "psz_runtime_server_registration_worker",
    allow: {
      server_registration_outbox: [],
      server_instances: [],
      provider_worker_instances: [],
    },
  },
  {
    login: "psz_ci_registration_backfill",
    group: "psz_runtime_registration_backfill",
    allow: { server_registration_outbox: [] },
  },
  {
    login: "psz_ci_bootstrap",
    group: "psz_runtime_process_bootstrap_worker",
    allow: {
      server_process_bootstrap_operations: ["SELECT", "INSERT", "UPDATE"],
      provider_provisioning_operations: ["SELECT"],
      server_registration_outbox: [],
      server_instances: [],
    },
  },
  {
    login: "psz_ci_inventory",
    group: "psz_runtime_inventory_worker",
    allow: {
      service_request_nonces: [],
      // The grant-only worker has no SELECT/UPDATE access to owned item projections.
    },
  },
  {
    login: "psz_ci_maintenance",
    group: "psz_runtime_maintenance",
    allow: {
      service_request_nonces: ["SELECT", "DELETE"],
      steam_auth_rate_limit_buckets: ["SELECT", "DELETE"],
      session_rate_limit_buckets: ["SELECT", "DELETE"],
      account_link_rate_limit_buckets: ["SELECT", "DELETE"],
      account_identity_link_challenges: ["SELECT", "DELETE"],
      account_identity_unlink_challenges: ["SELECT", "DELETE"],
      mobile_auth_challenges: ["SELECT", "DELETE"],
      account_sessions: ["SELECT", "DELETE"],
      server_instances: [],
      matchmaking_matches: ["SELECT", "UPDATE"],
      matchmaking_match_players: ["SELECT"],
      matchmaking_tickets: ["SELECT", "UPDATE"],
      match_allocations: ["SELECT", "UPDATE"],
      admission_reservations: ["SELECT", "UPDATE"],
      expired_match_recovery_cursor: ["SELECT", "UPDATE"],
    },
  },
];

const privileges = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
const admin = new Pool({ connectionString: adminUrl, max: 2, connectionTimeoutMillis: 5000 });

function quoteLiteral(value) {
  return "'" + value.replaceAll("'", "''") + "'";
}

function createUuid() {
  return randomUUID();
}

function fail(message) {
  throw new Error(message);
}

async function hasColumnOrTablePrivilege(client, tableName, columnName, privilege) {
  const result = privilege === "DELETE"
    ? await client.query(
      "SELECT has_table_privilege(current_user, $1, $2) AS allowed",
      ["public." + tableName, privilege],
    )
    : await client.query(
      "SELECT has_column_privilege(current_user, $1, $2, $3) AS allowed",
      ["public." + tableName, columnName, privilege],
    );
  return result.rows[0]?.allowed === true;
}

function createRolePool(login, max = 1) {
  const url = new URL(adminUrl);
  url.username = login;
  url.password = rolePassword;
  return new Pool({ connectionString: url.toString(), max, connectionTimeoutMillis: 5000 });
}

async function expectPermissionDenied(pool, sql, label) {
  try {
    await pool.query(sql);
    fail(label + " unexpectedly succeeded.");
  } catch (error) {
    if (error?.code !== "42501") throw error;
  }
}

async function main() {
  const groupRoleStatus = await admin.query(
    "SELECT rolname, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit " +
    "FROM pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname",
    [groups],
  );
  if (groupRoleStatus.rowCount !== groups.length || groupRoleStatus.rows.some(role =>
    role.rolcanlogin || role.rolsuper || role.rolcreatedb || role.rolcreaterole ||
    role.rolreplication || role.rolbypassrls || !role.rolinherit
  )) {
    fail("Every runtime group role must be NOLOGIN/INHERIT with no elevated role attributes.");
  }

  const cleanupProbePrincipal = "ci-maintenance-" + createUuid();
  const cleanupProbeNonce = createUuid();
  await admin.query(
    "INSERT INTO service_request_nonces (principal_id, nonce, expires_at) " +
    "VALUES ($1, $2, clock_timestamp() - INTERVAL '1 hour')",
    [cleanupProbePrincipal, cleanupProbeNonce],
  );

  let inventoryTestAccountId = null;
  let provisioningIntent = null;
  let providerTerminationOperationId = null;
  let provisioningOperationId = null;
  let providerServerId = null;
  let registrationRequestId = null;
  let serverInstanceId = null;
  let heartbeatToken = null;
  let admissionCredential = null;
  let lifecycleHeartbeatToken = null;
  let lifecycleProcessCredential = null;
  let admissionFixture = null;
  const registrationEncryptionKey = randomBytes(32);
  const database = new URL(adminUrl);
  const databaseName = database.pathname.replace(/^\//, "");
  if (!databaseName) fail("Admin URL must identify a database.");

  for (const role of roles) {
    const exists = await admin.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role.login]);
    if (exists.rowCount) {
      await admin.query(
        `ALTER ROLE ${role.login} LOGIN INHERIT PASSWORD ${quoteLiteral(rolePassword)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
      );
    } else {
      await admin.query(
        `CREATE ROLE ${role.login} LOGIN INHERIT PASSWORD ${quoteLiteral(rolePassword)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`,
      );
    }
    for (const group of groups) {
      if (group !== role.group) await admin.query(`REVOKE ${group} FROM ${role.login}`);
    }
    await admin.query(`GRANT ${role.group} TO ${role.login}`);
  }

  const tableResult = await admin.query(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );
  const tables = tableResult.rows.map(row => row.tablename);
  if (!tables.includes("schema_migrations") || !tables.includes("accounts")) {
    fail("The privilege test database is not fully migrated.");
  }

  // Seed a deterministic active catalog definition in the disposable CI database.
  // Migration 046 creates category dictionaries but intentionally ships no live items.
  await admin.query(
    "INSERT INTO cosmetic_definitions " +
    "(cosmetic_id, category, display_name, presentation_key, is_active) " +
    "VALUES ('ci_inventory_role_probe', 'character_outfit', 'CI Inventory Role Probe', 'ci/inventory-role-probe', TRUE) " +
    "ON CONFLICT (cosmetic_id) DO UPDATE SET is_active = TRUE",
  );

  const ownerResult = await admin.query(
    "SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace " +
    "WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) <> 'psz_migrator'",
  );
  if (ownerResult.rows[0].count !== 0) {
    fail("Not all public tables are owned by psz_migrator; the least-privilege migration path was not used.");
  }

  const migratorUrl = new URL(adminUrl);
  migratorUrl.username = "psz_migrator";
  migratorUrl.password = rolePassword;
  const migrator = new Pool({ connectionString: migratorUrl.toString(), max: 1, connectionTimeoutMillis: 5000 });
  try {
    const identity = await migrator.query(
      "SELECT current_user, r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls, r.rolinherit, r.rolcanlogin, " +
      "has_schema_privilege(current_user, 'public', 'CREATE') AS can_create " +
      "FROM pg_roles r WHERE r.rolname = current_user",
    );
    const m = identity.rows[0];
    if (!m || m.current_user !== "psz_migrator" || m.rolsuper || m.rolcreatedb || m.rolcreaterole ||
        m.rolreplication || m.rolbypassrls || !m.rolinherit || !m.rolcanlogin || !m.can_create) {
      fail("Migration role must be LOGIN/INHERIT, own migrated objects, have public CREATE, and have no elevated role attributes.");
    }
    for (const group of groups) {
      const membership = await migrator.query(
        "SELECT pg_has_role(current_user, $1, 'MEMBER') AS member",
        [group],
      );
      if (membership.rows[0].member) fail("Migration role must not inherit runtime role " + group + ".");
    }
    await migrator.query("CREATE TABLE public.psz_migrator_ddl_probe (id integer PRIMARY KEY)");
    await migrator.query("DROP TABLE public.psz_migrator_ddl_probe");
    await migrator.query("CREATE TABLE public.psz_migrator_default_privilege_probe (id integer PRIMARY KEY)");
    await migrator.query("CREATE SEQUENCE public.psz_migrator_default_sequence_probe");
    await migrator.query(
      "CREATE FUNCTION public.psz_migrator_default_function() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
    );
    const functionResult = await migrator.query("SELECT public.psz_migrator_default_function() AS value");
    if (functionResult.rows[0]?.value !== 1) fail("Migration role could not execute its own function.");
  } finally {
    await migrator.end();
  }
  tables.push("psz_migrator_default_privilege_probe");
  const probeOwner = await admin.query(
    "SELECT pg_get_userbyid(relowner) AS owner FROM pg_class " +
    "WHERE oid = 'public.psz_migrator_default_privilege_probe'::regclass",
  );
  if (probeOwner.rows[0]?.owner !== "psz_migrator") fail("New migration objects must be owned by psz_migrator.");

  for (const role of roles) {
    const url = new URL(adminUrl);
    url.username = role.login;
    url.password = rolePassword;
    const pool = new Pool({ connectionString: url.toString(), max: 1, connectionTimeoutMillis: 5000 });
    try {
      const identity = await pool.query(
        "SELECT current_user, current_database(), r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication, r.rolbypassrls, " +
        "has_schema_privilege(current_user, 'public', 'USAGE') AS schema_usage, " +
        "has_schema_privilege(current_user, 'public', 'CREATE') AS schema_create, " +
        "has_database_privilege(current_user, current_database(), 'CREATE') AS database_create " +
        "FROM pg_roles r WHERE r.rolname = current_user",
      );
      const row = identity.rows[0];
      if (!row || row.current_user !== role.login || row.rolsuper || row.rolcreatedb || row.rolcreaterole ||
          row.rolreplication || row.rolbypassrls || !row.schema_usage || row.schema_create || row.database_create) {
        fail(role.login + " has an unexpected role or schema privilege.");
      }

      for (const group of groups) {
        const membership = await pool.query("SELECT pg_has_role(current_user, $1, 'MEMBER') AS member", [group]);
        const expected = group === role.group;
        if (membership.rows[0].member !== expected) {
          fail(role.login + " has unexpected membership in " + group + ".");
        }
      }

      const inheritedRoles = await pool.query(
        "SELECT rolname FROM pg_roles WHERE rolname <> current_user " +
        "AND pg_has_role(current_user, oid, 'MEMBER') ORDER BY rolname",
      );
      const unexpectedMemberships = inheritedRoles.rows
        .map(row => row.rolname)
        .filter(name => name !== role.group);
      if (unexpectedMemberships.length !== 0) {
        fail(role.login + " inherits unexpected roles: " + unexpectedMemberships.join(", "));
      }

      for (const column of ["principal_id", "nonce", "expires_at", "created_at"]) {
        const select = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.service_request_nonces', $1, 'SELECT') AS allowed",
          [column],
        );
        const expectedSelect = role.login === "psz_ci_inventory"
          ? column !== "created_at"
          : (role.allow.service_request_nonces ?? []).includes("SELECT");
        if (select.rows[0].allowed !== expectedSelect) {
          fail(role.login + " has unexpected SELECT privilege on service_request_nonces." + column + ".");
        }

        const insert = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.service_request_nonces', $1, 'INSERT') AS allowed",
          [column],
        );
        const expectedInsert = role.login === "psz_ci_inventory"
          ? column !== "created_at"
          : (role.allow.service_request_nonces ?? []).includes("INSERT");
        if (insert.rows[0].allowed !== expectedInsert) {
          fail(role.login + " has unexpected INSERT privilege on service_request_nonces." + column + ".");
        }
      }

      const serverInstanceColumns = [
        "server_instance_id", "provider_server_id", "region", "build_id", "game_port", "max_players",
        "current_players", "status", "heartbeat_sequence", "last_heartbeat_at", "heartbeat_token_hash",
        "created_at", "updated_at", "process_generation", "admission_credential_hash",
        "admission_credential_issued_at", "registration_request_id",
      ];
      const serverInstanceSelectColumns = [
        "server_instance_id", "provider_server_id", "region", "build_id", "game_port", "max_players",
        "current_players", "status", "heartbeat_sequence", "last_heartbeat_at", "heartbeat_token_hash",
        "created_at", "updated_at", "process_generation", "admission_credential_hash", "registration_request_id",
      ];
      const serverInstanceInsertColumns = [
        "server_instance_id", "provider_server_id", "region", "build_id", "game_port", "max_players",
        "heartbeat_token_hash", "process_generation", "admission_credential_hash",
        "admission_credential_issued_at", "registration_request_id",
      ];
      const serverInstanceUpdateColumns = [
        "status", "heartbeat_sequence", "last_heartbeat_at", "heartbeat_token_hash", "updated_at",
        "current_players", "process_generation", "admission_credential_hash", "admission_credential_issued_at",
      ];
      const bootstrapServerInstanceSelectColumns = [
        "server_instance_id", "status", "last_heartbeat_at", "process_generation",
        "heartbeat_token_hash", "admission_credential_hash",
      ];
      const matchmakingServerInstanceSelectColumns = [
        "server_instance_id", "provider_server_id", "region", "build_id", "max_players",
        "current_players", "status", "last_heartbeat_at", "process_generation",
      ];
      const matchmakingServerInstanceUpdateColumns = ["status", "updated_at"];
      const maintenanceServerInstanceSelectColumns = [
        "server_instance_id", "status", "last_heartbeat_at", "created_at", "process_generation",
      ];
      const maintenanceServerInstanceUpdateColumns = ["status", "updated_at"];
      const registrationServerInstanceSelectColumns = [
        "server_instance_id", "provider_server_id", "region", "build_id", "game_port", "max_players",
        "heartbeat_token_hash", "admission_credential_hash", "process_generation", "status", "registration_request_id",
      ];
      const registrationServerInstanceInsertColumns = [];
      const registrationServerInstanceUpdateColumns = ["updated_at"];
      for (const column of serverInstanceColumns) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          const allowed = await hasColumnOrTablePrivilege(pool, "server_instances", column, privilege);
          const expected = (role.login === "psz_ci_api" && (
            (privilege === "SELECT" && serverInstanceSelectColumns.includes(column)) ||
            (privilege === "INSERT" && serverInstanceInsertColumns.includes(column)) ||
            (privilege === "UPDATE" && serverInstanceUpdateColumns.includes(column))
          )) || (role.login === "psz_ci_bootstrap" &&
            privilege === "SELECT" && bootstrapServerInstanceSelectColumns.includes(column)) ||
            (role.login === "psz_ci_matchmaking" && (
              (privilege === "SELECT" && matchmakingServerInstanceSelectColumns.includes(column)) ||
              (privilege === "UPDATE" && matchmakingServerInstanceUpdateColumns.includes(column))
            )) || (role.login === "psz_ci_maintenance" && (
              (privilege === "SELECT" && maintenanceServerInstanceSelectColumns.includes(column)) ||
              (privilege === "UPDATE" && maintenanceServerInstanceUpdateColumns.includes(column))
            )) || (role.login === "psz_ci_registration" && (
              (privilege === "SELECT" && registrationServerInstanceSelectColumns.includes(column)) ||
              (privilege === "INSERT" && registrationServerInstanceInsertColumns.includes(column)) ||
              (privilege === "UPDATE" && registrationServerInstanceUpdateColumns.includes(column))
            )) || (role.allow.server_instances ?? []).includes(privilege);
          if (allowed !== expected) {
            fail(role.login + " has unexpected " + privilege + " privilege on server_instances." + column + ".");
          }
        }
      }

      const providerWorkerInstanceColumns = [
        "worker_id", "started_at", "last_seen_at", "stopped_at", "health_status", "last_error_code",
      ];
      const providerWorkerInstanceSelectColumns = role.login === "psz_ci_api"
        ? ["last_seen_at", "stopped_at"]
        : (role.login === "psz_ci_provider_ops" || role.login === "psz_ci_registration")
          ? ["worker_id", "stopped_at"]
          : [];
      const providerWorkerInstanceInsertColumns = [
        "worker_id", "started_at", "last_seen_at", "stopped_at", "health_status", "last_error_code",
      ];
      const providerWorkerInstanceUpdateColumns = [
        "last_seen_at", "stopped_at", "health_status", "last_error_code",
      ];
      for (const column of providerWorkerInstanceColumns) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          const allowed = await hasColumnOrTablePrivilege(pool, "provider_worker_instances", column, privilege);
          const isWorker = role.login === "psz_ci_provider_ops" || role.login === "psz_ci_registration";
          const expected =
            (privilege === "SELECT" && providerWorkerInstanceSelectColumns.includes(column)) ||
            (isWorker && privilege === "INSERT" && providerWorkerInstanceInsertColumns.includes(column)) ||
            (isWorker && privilege === "UPDATE" && providerWorkerInstanceUpdateColumns.includes(column));
          if (allowed !== expected) {
            fail(role.login + " has unexpected " + privilege + " privilege on provider_worker_instances." + column + ".");
          }
        }
      }

      const providerOperationSelectColumns = [
        "operation_id", "server_instance_id", "provider_server_id", "operation_type", "status",
        "attempts", "available_at", "locked_by", "locked_until", "created_at", "failure_attempts",
      ];
      const providerOperationUpdateColumns = [
        "status", "attempts", "available_at", "worker_id", "locked_by", "locked_until",
        "last_error_code", "updated_at", "completed_at", "failure_attempts",
      ];
      const providerOperationColumns = [
        "operation_id", "server_instance_id", "provider_server_id", "operation_type", "status",
        "attempts", "available_at", "worker_id", "locked_by", "locked_until", "last_error_code",
        "created_at", "updated_at", "completed_at", "manual_retry_count", "failure_attempts",
      ];
      for (const column of providerOperationColumns) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          const allowed = await hasColumnOrTablePrivilege(pool, "provider_operations", column, privilege);
          const expected = role.login === "psz_ci_api"
            ? ["SELECT", "INSERT", "UPDATE"].includes(privilege)
            : role.login === "psz_ci_provider_ops" && (
              (privilege === "SELECT" && providerOperationSelectColumns.includes(column)) ||
              (privilege === "UPDATE" && providerOperationUpdateColumns.includes(column))
            );
          if (allowed !== expected) {
            fail(role.login + " has unexpected " + privilege + " privilege on provider_operations." + column + ".");
          }
        }
      }

      const matchAllocationColumns = [
        "allocation_request_id", "account_id", "match_id", "server_instance_id",
        "server_process_generation", "status", "expires_at", "created_at",
      ];
      const matchAllocationSelectColumns = matchAllocationColumns;
      const matchAllocationInsertColumns = [
        "allocation_request_id", "account_id", "match_id", "server_instance_id",
        "server_process_generation", "expires_at",
      ];
      const matchAllocationUpdateColumns = ["status", "expires_at"];
      for (const column of matchAllocationColumns) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          const allowed = await hasColumnOrTablePrivilege(pool, "match_allocations", column, privilege);
          const expected = (role.login === "psz_ci_api" && (
            (privilege === "SELECT" && matchAllocationSelectColumns.includes(column)) ||
            (privilege === "INSERT" && matchAllocationInsertColumns.includes(column)) ||
            (privilege === "UPDATE" && matchAllocationUpdateColumns.includes(column))
          )) || (role.allow.match_allocations ?? []).includes(privilege);
          if (allowed !== expected) {
            fail(role.login + " has unexpected " + privilege + " privilege on match_allocations." + column + ".");
          }
        }
      }

      const admissionReservationColumns = [
        "reservation_id", "account_id", "match_id", "server_instance_id", "status", "expires_at",
        "created_at", "consumed_at", "allocation_request_id", "server_process_generation",
        "issuance_fingerprint", "protected_grant_token",
      ];
      const admissionReservationSelectColumns = [
        "reservation_id", "account_id", "match_id", "server_instance_id", "status", "expires_at",
        "allocation_request_id", "server_process_generation", "issuance_fingerprint", "protected_grant_token",
      ];
      const admissionReservationInsertColumns = [
        "reservation_id", "allocation_request_id", "account_id", "match_id", "server_instance_id",
        "server_process_generation", "expires_at", "issuance_fingerprint", "protected_grant_token",
      ];
      const admissionReservationUpdateColumns = ["status", "consumed_at", "protected_grant_token"];
      for (const column of admissionReservationColumns) {
        for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
          const allowed = await hasColumnOrTablePrivilege(pool, "admission_reservations", column, privilege);
          const expected = (role.login === "psz_ci_api" && (
            (privilege === "SELECT" && admissionReservationSelectColumns.includes(column)) ||
            (privilege === "INSERT" && admissionReservationInsertColumns.includes(column)) ||
            (privilege === "UPDATE" && admissionReservationUpdateColumns.includes(column))
          )) || (role.login === "psz_ci_maintenance" &&
            (privilege === "SELECT" || privilege === "UPDATE"));
          if (allowed !== expected) {
            fail(role.login + " has unexpected " + privilege + " privilege on admission_reservations." + column + ".");
          }
        }
      }

      const nonceExpiryUpdate = await pool.query(
        "SELECT has_column_privilege(current_user, 'public.service_request_nonces', 'expires_at', 'UPDATE') AS allowed",
      );
      if (nonceExpiryUpdate.rows[0].allowed !== (role.login === "psz_ci_inventory" || role.login === "psz_ci_api")) {
        fail(role.login + " has unexpected UPDATE privilege on service_request_nonces.expires_at.");
      }
      for (const column of ["principal_id", "nonce", "created_at"]) {
        const result = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.service_request_nonces', $1, 'UPDATE') AS allowed",
          [column],
        );
        const expectedColumnUpdate = role.login === "psz_ci_api";
        if (result.rows[0].allowed !== expectedColumnUpdate) {
          fail(role.login + " has unexpected UPDATE on service_request_nonces." + column + ".");
        }
      }

      for (const column of [
        "item_instance_id", "account_id", "cosmetic_id", "ownership_authority",
        "origin", "state", "provider_item_instance_id", "provider_item_definition_id",
        "grant_idempotency_key", "version", "created_at", "updated_at",
      ]) {
        const result = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.player_inventory_items', $1, 'UPDATE') AS allowed",
          [column],
        );
        if (result.rows[0].allowed !== false) {
          fail(role.login + " has unexpected UPDATE privilege on player_inventory_items." + column + ".");
        }
      }

      const inventoryColumns = [
        "item_instance_id", "account_id", "cosmetic_id", "ownership_authority",
        "origin", "state", "provider_item_instance_id", "provider_item_definition_id",
        "grant_idempotency_key", "version", "created_at", "updated_at",
      ];
      for (const column of inventoryColumns) {
        const result = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.player_inventory_items', $1, 'SELECT') AS allowed",
          [column],
        );
        if (result.rows[0].allowed !== false) {
          fail(role.login + " has unexpected SELECT privilege on player_inventory_items." + column + ".");
        }
      }

      const cosmeticDefinitionColumns = [
        "cosmetic_id", "category", "display_name", "description", "presentation_key",
        "steam_market_eligible", "is_active", "created_at", "updated_at",
      ];
      for (const column of cosmeticDefinitionColumns) {
        const result = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.cosmetic_definitions', $1, 'SELECT') AS allowed",
          [column],
        );
        if (role.login === "psz_ci_inventory" && result.rows[0].allowed !== false) {
          fail("Inventory worker has unexpected SELECT privilege on cosmetic_definitions." + column + ".");
        }
      }

      const inventoryEventColumns = [
        "event_id", "item_instance_id", "account_id", "event_type", "actor_kind", "actor_id",
        "reason_code", "idempotency_key", "from_state", "to_state", "occurred_at", "item_version",
      ];
      const inventoryEventInsertColumns = [
        "event_id", "item_instance_id", "account_id", "event_type", "actor_kind", "actor_id",
        "reason_code", "idempotency_key", "to_state", "item_version",
      ];
      for (const column of inventoryEventColumns) {
        const select = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.player_inventory_events', $1, 'SELECT') AS allowed",
          [column],
        );
        if (select.rows[0].allowed !== false) {
          fail(role.login + " has unexpected SELECT privilege on player_inventory_events." + column + ".");
        }
        const insert = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.player_inventory_events', $1, 'INSERT') AS allowed",
          [column],
        );
        const expectedInsert = role.login === "psz_ci_inventory" &&
          inventoryEventInsertColumns.includes(column);
        if (insert.rows[0].allowed !== expectedInsert) {
          fail(role.login + " has unexpected INSERT privilege on player_inventory_events." + column + ".");
        }
      }

      const inventoryOperationSelectColumns = [
        "idempotency_key", "request_payload", "result_item_instance_id",
      ];
      const inventoryOperationInsertColumns = [
        "operation_id", "idempotency_key", "operation_type", "request_payload",
        "result_item_instance_id", "actor_kind", "actor_id", "reason_code",
      ];
      const inventoryOperationColumns = [
        ...inventoryOperationSelectColumns,
        "operation_type", "actor_kind", "actor_id", "reason_code", "created_at",
      ];
      for (const column of new Set(inventoryOperationColumns)) {
        const result = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.player_inventory_operations', $1, 'SELECT') AS allowed",
          [column],
        );
        const expected = role.login === "psz_ci_inventory" &&
          inventoryOperationSelectColumns.includes(column);
        if (result.rows[0].allowed !== expected) {
          fail(role.login + " has unexpected SELECT privilege on player_inventory_operations." + column + ".");
        }
      }
      const inventoryOperationAllColumns = [
        "operation_id", "idempotency_key", "operation_type", "request_payload",
        "result_item_instance_id", "actor_kind", "actor_id", "reason_code", "created_at",
      ];
      for (const column of inventoryOperationAllColumns) {
        const result = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.player_inventory_operations', $1, 'INSERT') AS allowed",
          [column],
        );
        const expected = role.login === "psz_ci_inventory" &&
          inventoryOperationInsertColumns.includes(column);
        if (result.rows[0].allowed !== expected) {
          fail(role.login + " has unexpected INSERT privilege on player_inventory_operations." + column + ".");
        }
      }

      const inventoryInsertColumns = [
        "item_instance_id", "account_id", "cosmetic_id", "origin", "grant_idempotency_key",
      ];
      for (const column of [
        ...inventoryInsertColumns,
        "ownership_authority", "provider_item_instance_id", "provider_item_definition_id",
        "state", "version", "created_at", "updated_at",
      ]) {
        const result = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.player_inventory_items', $1, 'INSERT') AS allowed",
          [column],
        );
        const expected = role.login === "psz_ci_inventory" && inventoryInsertColumns.includes(column);
        if (result.rows[0].allowed !== expected) {
          fail(role.login + " has unexpected INSERT privilege on player_inventory_items." + column + ".");
        }
      }
      if (role.login === "psz_ci_inventory") {
        await expectPermissionDenied(
          pool,
          "INSERT INTO public.player_inventory_items " +
          "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, " +
          "provider_item_instance_id, provider_item_definition_id, grant_idempotency_key) " +
          "VALUES ('" + createUuid() + "', 'missing-account', 'missing-cosmetic', 'steam', " +
          "'steam_import', 'steam-instance-probe', 'steam-definition-probe', 'steam:role-probe')",
          "Inventory worker direct Steam-authority insert",
        );
      }
      for (const column of [
        "item_instance_id", "account_id", "cosmetic_id", "ownership_authority",
        "origin", "provider_item_instance_id", "provider_item_definition_id",
        "grant_idempotency_key", "created_at",
      ]) {
        const result = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.player_inventory_items', $1, 'UPDATE') AS allowed",
          [column],
        );
        if (result.rows[0].allowed) {
          fail(role.login + " can rewrite immutable player_inventory_items." + column + ".");
        }
      }

      const accountIdColumnSelect = await pool.query(
        "SELECT has_column_privilege(current_user, 'public.accounts', 'account_id', 'SELECT') AS allowed",
      );
      if (accountIdColumnSelect.rows[0].allowed !== (role.login === "psz_ci_api")) {
        fail(role.login + " has unexpected SELECT privilege on accounts.account_id.");
      }
      for (const column of ["provider", "provider_subject", "account_id", "linked_at"]) {
        const identityUpdatePrivilege = await pool.query(
          "SELECT has_column_privilege(current_user, 'public.account_platform_identities', $1, 'UPDATE') AS allowed",
          [column],
        );
        if (identityUpdatePrivilege.rows[0].allowed !== false) {
          fail(role.login + " has unexpected UPDATE privilege on account_platform_identities." + column + ".");
        }
      }

      if (role.login === "psz_ci_api") {
        for (const column of [
          "registration_request_id", "provider_server_id", "region", "build_id", "game_port",
          "max_players", "heartbeat_token_ciphertext", "admission_credential_ciphertext",
          "admission_credential_hash", "status", "attempts", "available_at", "worker_id",
          "locked_by", "locked_until", "server_instance_id", "last_error_code",
          "created_at", "updated_at", "completed_at",
        ]) {
          const result = await pool.query(
            "SELECT has_column_privilege(current_user, 'public.server_registration_outbox', $1, 'SELECT') AS allowed",
            [column],
          );
          if (result.rows[0].allowed !== false) {
            fail("API role must not read server_registration_outbox." + column + ".");
          }
        }
      }

      if (role.login === "psz_ci_provisioning") {
        const readableRegistrationColumns = new Set([
          "registration_request_id", "provider_server_id", "region", "build_id",
          "game_port", "max_players", "heartbeat_token_hash", "admission_credential_hash",
          "status", "server_instance_id",
        ]);
        const insertableRegistrationColumns = new Set([
          "registration_request_id", "provider_server_id", "region", "build_id",
          "game_port", "max_players", "heartbeat_token_ciphertext",
          "admission_credential_ciphertext", "heartbeat_token_hash", "admission_credential_hash",
        ]);
        const registrationColumns = [
          "registration_request_id", "provider_server_id", "region", "build_id",
          "game_port", "max_players", "heartbeat_token_ciphertext",
          "admission_credential_ciphertext", "heartbeat_token_hash", "admission_credential_hash", "status",
          "attempts", "available_at", "worker_id", "locked_by", "locked_until",
          "server_instance_id", "last_error_code", "created_at", "updated_at", "completed_at",
        ];
        for (const column of registrationColumns) {
          const result = await pool.query(
            "SELECT has_column_privilege(current_user, 'public.server_registration_outbox', $1, 'SELECT') AS can_read, " +
            "has_column_privilege(current_user, 'public.server_registration_outbox', $1, 'INSERT') AS can_insert, " +
            "has_column_privilege(current_user, 'public.server_registration_outbox', $1, 'UPDATE') AS can_update",
            [column],
          );
          if (result.rows[0].can_read !== readableRegistrationColumns.has(column) ||
              result.rows[0].can_insert !== insertableRegistrationColumns.has(column) ||
              result.rows[0].can_update !== false) {
            fail("Provisioning worker has unexpected column privileges on server_registration_outbox." + column + ".");
          }
        }
        await expectPermissionDenied(
          pool,
          "UPDATE public.server_registration_outbox SET status = 'pending' WHERE FALSE",
          "Provisioning worker outbox UPDATE",
        );
        await expectPermissionDenied(
          pool,
          "INSERT INTO public.server_registration_outbox (status) VALUES ('pending')",
          "Provisioning worker outbox status INSERT",
        );
      }

      if (role.login === "psz_ci_registration") {
        const readableColumns = new Set([
          "registration_request_id", "provider_server_id", "region", "build_id", "game_port", "max_players",
          "heartbeat_token_hash", "admission_credential_hash", "status", "attempts",
          "available_at", "locked_until", "created_at", "locked_by",
        ]);
        const writableColumns = new Set([
          "status", "attempts", "worker_id", "locked_by", "locked_until", "updated_at",
          "server_instance_id", "completed_at", "last_error_code", "available_at",
        ]);
        const columns = [
          "registration_request_id", "provider_server_id", "region", "build_id", "game_port", "max_players",
          "heartbeat_token_hash", "admission_credential_hash", "status", "attempts",
          "available_at", "locked_until", "created_at", "locked_by", "worker_id",
          "updated_at", "server_instance_id", "completed_at", "last_error_code",
        ];
        for (const column of columns) {
          const result = await pool.query(
            "SELECT has_column_privilege(current_user, 'public.server_registration_outbox', $1, 'SELECT') AS can_read, " +
            "has_column_privilege(current_user, 'public.server_registration_outbox', $1, 'UPDATE') AS can_update",
            [column],
          );
          if (result.rows[0].can_read !== readableColumns.has(column) ||
              result.rows[0].can_update !== writableColumns.has(column)) {
            fail("Registration worker has unexpected column privileges on server_registration_outbox." + column + ".");
          }
        }
      }

      if (role.login === "psz_ci_registration_backfill") {
        const columns = [
          "registration_request_id", "provider_server_id", "region", "build_id", "game_port", "max_players",
          "heartbeat_token_ciphertext", "admission_credential_ciphertext", "heartbeat_token_hash",
          "admission_credential_hash", "status", "attempts", "available_at", "worker_id",
          "locked_by", "locked_until", "server_instance_id", "last_error_code", "created_at",
          "updated_at", "completed_at",
        ];
        const readable = new Set([
          "registration_request_id", "created_at", "heartbeat_token_ciphertext", "admission_credential_ciphertext",
          "heartbeat_token_hash", "admission_credential_hash",
        ]);
        const writable = new Set(["heartbeat_token_hash", "admission_credential_hash"]);
        for (const column of columns) {
          const result = await pool.query(
            "SELECT has_column_privilege(current_user, 'public.server_registration_outbox', $1, 'SELECT') AS can_read, " +
            "has_column_privilege(current_user, 'public.server_registration_outbox', $1, 'UPDATE') AS can_update",
            [column],
          );
          if (result.rows[0].can_read !== readable.has(column) ||
              result.rows[0].can_update !== writable.has(column)) {
            fail("Registration backfill role has unexpected column privileges on server_registration_outbox." + column + ".");
          }
        }
        await expectPermissionDenied(
          pool,
          "SELECT * FROM public.server_instances LIMIT 0",
          "Backfill role server instance read probe",
        );
      }

      if (role.login === "psz_ci_bootstrap") {
        const readableRegistrationColumns = new Set([
          "registration_request_id", "provider_server_id", "server_instance_id", "status",
          "heartbeat_token_ciphertext", "admission_credential_ciphertext",
          "heartbeat_token_hash", "admission_credential_hash",
        ]);
        for (const column of [
          "registration_request_id", "provider_server_id", "server_instance_id", "status",
          "heartbeat_token_ciphertext", "admission_credential_ciphertext",
          "heartbeat_token_hash", "admission_credential_hash",
          "region", "build_id", "game_port", "max_players", "attempts",
        ]) {
          const result = await pool.query(
            "SELECT has_column_privilege(current_user, 'public.server_registration_outbox', $1, 'SELECT') AS allowed",
            [column],
          );
          if (result.rows[0].allowed !== readableRegistrationColumns.has(column)) {
            fail("Bootstrap worker has unexpected SELECT privilege on server_registration_outbox." + column + ".");
          }
        }
      }

      for (const table of tables) {
        const expected = new Set(role.allow[table] ?? []);
        for (const privilege of privileges) {
          const result = await pool.query(
            "SELECT has_table_privilege(current_user, $1, $2) AS allowed",
            [`public.${table}`, privilege],
          );
          const actual = result.rows[0].allowed;
          if (actual !== expected.has(privilege)) {
            fail(`${role.login}: ${privilege} on public.${table} expected ${expected.has(privilege)}, got ${actual}.`);
          }
        }
        if (expected.has("SELECT")) {
          await pool.query(`SELECT 1 FROM public."${table}" LIMIT 0`);
        }
      }

      const functionPrivilege = await pool.query(
        "SELECT has_function_privilege(current_user, 'public.psz_migrator_default_function()', 'EXECUTE') AS allowed",
      );
      if (functionPrivilege.rows[0].allowed) {
        fail(role.login + " unexpectedly has EXECUTE on a new migration-owned function.");
      }

      const inventoryLockFunctionPrivilege = await pool.query(
        "SELECT has_function_privilege(current_user, 'public.psz_inventory_lock_active_cosmetic_definition(text)', 'EXECUTE') AS allowed",
      );
      if (inventoryLockFunctionPrivilege.rows[0].allowed !== (role.login === "psz_ci_inventory")) {
        fail(role.login + " has unexpected EXECUTE privilege on the inventory catalog lock function.");
      }

      const catalogLockDefinition = await pool.query(
        "SELECT prosecdef, proconfig, pg_get_userbyid(proowner) AS owner " +
        "FROM pg_proc WHERE oid = 'public.psz_inventory_lock_active_cosmetic_definition(text)'::regprocedure",
      );
      const catalogLockConfig = catalogLockDefinition.rows[0]?.proconfig ?? [];
      if (catalogLockDefinition.rows[0]?.prosecdef !== true ||
          !catalogLockConfig.includes("search_path=pg_catalog, public") ||
          catalogLockDefinition.rows[0]?.owner !== "psz_migrator") {
        fail("Inventory catalog lock must be owned by psz_migrator and SECURITY DEFINER with a fixed search_path.");
      }

      for (const functionSignature of [
        "public.psz_account_has_steam_inventory(text)",
        "public.reject_steam_identity_delete_with_inventory()",
        "public.require_linked_steam_identity_for_inventory()",
        "public.reject_steam_inventory_lifecycle_mutation()",
        "public.reject_player_inventory_identity_mutation()",
        "public.reject_player_inventory_ledger_mutation()",
        "public.require_player_inventory_state_event()",
        "public.require_player_inventory_operation_consistency()",
        "public.require_player_inventory_event_version()",
      ]) {
        const privilege = await pool.query(
          "SELECT has_function_privilege(current_user, $1, 'EXECUTE') AS allowed",
          [functionSignature],
        );
        if (privilege.rows[0].allowed !== false) {
          fail(role.login + " has unexpected EXECUTE privilege on trigger-only function " + functionSignature + ".");
        }
        if ([
          "public.psz_account_has_steam_inventory(text)",
          "public.reject_steam_identity_delete_with_inventory()",
          "public.require_linked_steam_identity_for_inventory()",
          "public.require_player_inventory_state_event()",
          "public.require_player_inventory_operation_consistency()",
          "public.require_player_inventory_event_version()",
        ].includes(functionSignature)) {
          const definition = await pool.query(
            "SELECT prosecdef, proconfig, pg_get_userbyid(proowner) AS owner " +
            "FROM pg_proc WHERE oid = $1::regprocedure",
            [functionSignature],
          );
          const config = definition.rows[0]?.proconfig ?? [];
          if (definition.rows[0]?.prosecdef !== true ||
              !config.includes("search_path=pg_catalog, public") ||
              definition.rows[0]?.owner !== "psz_migrator") {
            fail("Privileged inventory function " + functionSignature +
              " must be owned by psz_migrator and SECURITY DEFINER with a fixed search_path.");
          }
        }
      }

      const publicFunctions = await pool.query(
        "SELECT p.oid = 'public.psz_inventory_lock_active_cosmetic_definition(text)'::regprocedure AS is_catalog_lock, " +
        "has_function_privilege(current_user, p.oid, 'EXECUTE') AS allowed " +
        "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace " +
        "WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p', 'a', 'w')",
      );
      for (const fn of publicFunctions.rows) {
        const expected = role.login === "psz_ci_inventory" && fn.is_catalog_lock === true;
        if (fn.allowed !== expected) {
          fail(role.login + " has unexpected EXECUTE privilege on a public-schema function.");
        }
      }

      const sequences = await pool.query(
        "SELECT sequencename FROM pg_sequences WHERE schemaname = 'public' ORDER BY sequencename",
      );
      for (const sequence of sequences.rows) {
        for (const privilege of ["USAGE", "SELECT", "UPDATE"]) {
          const result = await pool.query(
            "SELECT has_sequence_privilege(current_user, $1, $2) AS allowed",
            [`public.${sequence.sequencename}`, privilege],
          );
          if (result.rows[0].allowed) fail(role.login + " unexpectedly has " + privilege + " on sequence " + sequence.sequencename + ".");
        }
      }

      await expectPermissionDenied(pool, "CREATE TABLE public.psz_runtime_ddl_probe (id integer)", role.login + " CREATE TABLE");
      await expectPermissionDenied(pool, "ALTER TABLE public.accounts ADD COLUMN psz_runtime_probe integer", role.login + " ALTER TABLE");
      await expectPermissionDenied(pool, "TRUNCATE TABLE public.accounts", role.login + " TRUNCATE");
      await expectPermissionDenied(pool, "CREATE ROLE psz_runtime_role_probe", role.login + " CREATE ROLE");

      if (role.login === "psz_ci_api") {
        const operationId = randomBytes(16).toString("hex").replace(
          /^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})$/,
          "$1-$2-$3-$4-$5",
        );
        const provisionOperationId = randomBytes(16).toString("hex").replace(
          /^(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})$/,
          "$1-$2-$3-$4-$5",
        );
        await pool.query(
          "INSERT INTO provider_operation_admin_audit (operation_id, actor_principal_id, action, outcome) " +
          "VALUES ($1::uuid, 'ci-role-check', 'retry_dead_letter', 'not_found')",
          [operationId],
        );
        await pool.query(
          "INSERT INTO provider_provisioning_admin_audit (operation_id, actor_principal_id, action, outcome) " +
          "VALUES ($1::uuid, 'ci-role-check', 'retry_dead_letter', 'not_found')",
          [provisionOperationId],
        );
        const auditRows = await admin.query(
          "SELECT " +
          "(SELECT count(*)::int FROM provider_operation_admin_audit WHERE operation_id = $1::uuid) AS operation_rows, " +
          "(SELECT count(*)::int FROM provider_provisioning_admin_audit WHERE operation_id = $2::uuid) AS provisioning_rows",
          [operationId, provisionOperationId],
        );
        if (auditRows.rows[0]?.operation_rows !== 1 || auditRows.rows[0]?.provisioning_rows !== 1) {
          fail("API runtime role could not insert identity-backed audit rows.");
        }
      }

      if (role.login === "psz_ci_api") {
        await new PostgresProviderWorkerRegistry(pool).getSummary();
      }

      if (role.login === "psz_ci_api") {
        const accountId = "ci-role-" + createUuid();
        const steamId = (10_000_000_000_000_000n + BigInt("0x" + randomBytes(8).toString("hex")) % 90_000_000_000_000_000n).toString();
        const accountStore = new PostgresSteamAccountStore(pool);
        const account = await accountStore.findOrCreateSteamAccount({
          proposedAccountId: accountId,
          steamId,
        });
        if (account.accountId !== accountId || !account.created) fail("API role could not create a canonical account.");
        inventoryTestAccountId = account.accountId;

        // Exercise link/unlink transactions using the restricted API login.
        const identityStore = new PostgresAccountIdentityLinkStore(pool);
        const sessionBindingHash = randomBytes(32).toString("hex");
        const linkChallengeId = createUuid();
        const linkTokenHash = randomBytes(32);
        await identityStore.createChallenge({
          challengeId: linkChallengeId,
          tokenHash: linkTokenHash,
          accountId,
          sessionBindingHash,
          provider: "google",
          expiresAt: new Date(Date.now() + 5 * 60_000),
        });
        const linked = await identityStore.completeLink({
          challengeId: linkChallengeId,
          tokenHash: linkTokenHash,
          accountId,
          sessionBindingHash,
          provider: "google",
          providerSubject: "ci-google-" + createUuid(),
        });
        if (linked.status !== "linked") fail("API role could not complete an account identity link.");
        if (!(await identityStore.listLinkedIdentities(accountId)).some(identity => identity.provider === "google")) {
          fail("API role could not list a newly linked identity.");
        }

        // Seed a valid provider-owned Steam inventory tuple as the database owner.
        const steamInventoryItemId = createUuid();
        const steamInventoryKey = "ci:api-steam-inventory:" + steamInventoryItemId;
        const steamInventoryClient = await admin.connect();
        try {
          await steamInventoryClient.query("BEGIN");
          await steamInventoryClient.query(
            "INSERT INTO player_inventory_operations " +
            "(operation_id, idempotency_key, operation_type, request_payload, result_item_instance_id, actor_kind, actor_id, reason_code) " +
            "VALUES ($1::uuid, $2, 'grant', $3::jsonb, $4::uuid, 'provider', 'steam-reconciler', 'provider_import')",
            [createUuid(), steamInventoryKey, JSON.stringify({
              operationType: "grant",
              accountId,
              cosmeticId: "ci_inventory_role_probe",
              origin: "steam_import",
              actorKind: "provider",
              actorId: "steam-reconciler",
              reasonCode: "provider_import",
            }), steamInventoryItemId],
          );
          await steamInventoryClient.query(
            "INSERT INTO player_inventory_items " +
            "(item_instance_id, account_id, cosmetic_id, ownership_authority, origin, provider_item_instance_id, provider_item_definition_id, grant_idempotency_key) " +
            "VALUES ($1::uuid, $2, 'ci_inventory_role_probe', 'steam', 'steam_import', $3, 'steam-def-ci', $4)",
            [steamInventoryItemId, accountId, "steam-instance-ci:" + steamInventoryItemId, steamInventoryKey],
          );
          await steamInventoryClient.query(
            "INSERT INTO player_inventory_events " +
            "(event_id, item_instance_id, account_id, event_type, actor_kind, actor_id, reason_code, idempotency_key, item_version, to_state) " +
            "VALUES ($1::uuid, $2::uuid, $3, 'granted', 'provider', 'steam-reconciler', 'provider_import', $4, 1, 'available')",
            [createUuid(), steamInventoryItemId, accountId, steamInventoryKey],
          );
          await steamInventoryClient.query("COMMIT");
        } catch (error) {
          await steamInventoryClient.query("ROLLBACK").catch(() => undefined);
          throw error;
        } finally {
          steamInventoryClient.release();
        }
        const steamUnlinkChallengeId = createUuid();
        const steamUnlinkTokenHash = randomBytes(32);
        await identityStore.createUnlinkChallenge({
          challengeId: steamUnlinkChallengeId,
          tokenHash: steamUnlinkTokenHash,
          accountId,
          sessionBindingHash,
          provider: "steam",
          expiresAt: new Date(Date.now() + 5 * 60_000),
        });
        const steamUnlink = await identityStore.completeUnlink({
          challengeId: steamUnlinkChallengeId,
          tokenHash: steamUnlinkTokenHash,
          accountId,
          sessionBindingHash,
          provider: "steam",
          providerSubject: steamId,
          usableLoginProviders: ["steam", "google"],
        });
        if (steamUnlink.status !== "steam_inventory_present") {
          fail("API role did not block Steam unlink while Steam-owned inventory existed.");
        }
        let directSteamDeleteBlocked = false;
        try {
          await pool.query(
            "DELETE FROM account_platform_identities WHERE provider = 'steam' AND provider_subject = $1 AND account_id = $2",
            [steamId, accountId],
          );
        } catch (error) {
          directSteamDeleteBlocked =
            typeof error === "object" && error !== null && "code" in error && error.code === "PZ001";
        }
        if (!directSteamDeleteBlocked) {
          fail("Database trigger did not block direct API-role deletion of a Steam identity with owned inventory.");
        }

        const unlinkChallengeId = createUuid();
        const unlinkTokenHash = randomBytes(32);
        const googleIdentity = await identityStore.findLinkedIdentity(accountId, "google");
        if (!googleIdentity) fail("API role could not resolve the linked Google identity.");
        await identityStore.createUnlinkChallenge({
          challengeId: unlinkChallengeId,
          tokenHash: unlinkTokenHash,
          accountId,
          sessionBindingHash,
          provider: "google",
          expiresAt: new Date(Date.now() + 5 * 60_000),
        });
        const unlinked = await identityStore.completeUnlink({
          challengeId: unlinkChallengeId,
          tokenHash: unlinkTokenHash,
          accountId,
          sessionBindingHash,
          provider: "google",
          providerSubject: googleIdentity.providerSubject,
          usableLoginProviders: ["steam", "google"],
        });
        if (unlinked.status !== "unlinked") fail("API role could not complete a safe account identity unlink.");
        if ((await identityStore.listLinkedIdentities(accountId)).some(identity => identity.provider === "google")) {
          fail("API role did not remove the unlinked provider identity.");
        }

        const ticketStore = new PostgresMatchmakingTicketStore(pool, 180);
        for (let index = 0; index < 10; index += 1) {
          const queuedAccountId = "ci-match-" + createUuid();
          const queuedSteamId = (
            10_000_000_000_000_000n +
            BigInt("0x" + randomBytes(8).toString("hex")) % 90_000_000_000_000_000n
          ).toString();
          const queuedAccount = await accountStore.findOrCreateSteamAccount({
            proposedAccountId: queuedAccountId,
            steamId: queuedSteamId,
          });
          if (!queuedAccount.created) fail("API role could not create a unique matchmaking test account.");
          const queued = await ticketStore.enqueue({
            accountId: queuedAccountId,
            requestId: "ci-match-" + createUuid(),
            region: "europe",
            playlist: "mutation-wars",
            buildId: "ci-role-probe",
          });
          if (queued.status !== "created") fail("API role could not enqueue a 5v5 matchmaking test ticket.");
        }
        const ticket = await ticketStore.enqueue({
          accountId,
          requestId: "ci-" + createUuid(),
          region: "europe",
          playlist: "mutation_wars",
          buildId: "ci-role-probe",
        });
        if (ticket.status !== "created") fail("API role could not enqueue a matchmaking ticket.");
        if (!(await ticketStore.findCurrent(accountId))) fail("API role could not read its matchmaking ticket.");
        if (await ticketStore.cancel(accountId) !== "cancelled") fail("API role could not cancel its matchmaking ticket.");

        const now = new Date();
        const sessionId = createUuid();
        const tokenHash = randomBytes(32).toString("hex");
        const sessionStore = new PostgresSessionStore(pool);
        await sessionStore.create({
          id: sessionId,
          accountId,
          tokenHash,
          createdAt: now,
          expiresAt: new Date(now.getTime() + 5 * 60_000),
          absoluteExpiresAt: new Date(now.getTime() + 60 * 60_000),
        });
        if (!(await sessionStore.findActiveByTokenHash(tokenHash, now))) fail("API role could not read an active session.");
        if (!(await sessionStore.revoke({ id: sessionId, tokenHash, now }))) fail("API role could not revoke a session.");

        const nonceStore = new PostgresServiceRequestNonceStore(pool);
        const nonce = createUuid();
        const nonceExpiry = Math.floor(Date.now() / 1000) + 60;
        if (!(await nonceStore.claim("ci-role-probe", nonce, nonceExpiry))) fail("API role could not claim a request nonce.");
        if (await nonceStore.claim("ci-role-probe", nonce, nonceExpiry)) fail("API role accepted a replayed request nonce.");

        const mobileStore = new PostgresMobileAuthChallengeStore(pool);
        const mobileNonce = randomBytes(32).toString("base64url");
        const mobileChallenge = await mobileStore.create("google", mobileNonce);
        if (!(await mobileStore.findActive({ challengeId: mobileChallenge.challengeId, provider: "google" }))) {
          fail("API role could not read an active mobile authentication challenge.");
        }
        if (!(await mobileStore.consume({
          challengeId: mobileChallenge.challengeId,
          provider: "google",
          nonce: mobileNonce,
        }))) fail("API role could not consume a mobile authentication challenge.");

        const request = new Request("https://psz-ci.invalid/");
        const pepper = "ci-runtime-role-probe-pepper-32-bytes";
        const accountLinkLimiter = new PostgresAccountLinkRateLimiter(pool, {
          getTrustedClientKey: () => "ci-runtime-role-client",
          clientKeyHashPepper: pepper,
        });
        if (!(await accountLinkLimiter.consume({ accountId, action: "start", request }))) {
          fail("API role could not use the account-link rate limiter.");
        }
        const sessionLimiter = new PostgresSessionRateLimiter(pool, {
          getTrustedClientKey: () => "ci-runtime-role-client",
          clientKeyHashPepper: pepper,
        });
        if (!(await sessionLimiter.consume({ accountId, action: "matchmaking", request }))) {
          fail("API role could not use the session rate limiter.");
        }
        const steamLimiter = new PostgresSteamAuthRateLimiter(pool, {
          getTrustedClientKey: () => "ci-runtime-role-client",
          clientKeyHashPepper: pepper,
        });
        if (!(await steamLimiter.consume(request))) fail("API role could not use the Steam auth rate limiter.");
      }

      if (role.login === "psz_ci_api") {
        const registry = new PostgresDedicatedServerRegistry(pool);
        const server = await registry.provision({
          registrationRequestId: createUuid(),
          providerServerId: "ci-termination-" + createUuid(),
          region: "europe",
          buildId: "ci-role-probe",
          gamePort: 27017,
          maxPlayers: 10,
          heartbeatToken: "pszsrv_" + randomBytes(32).toString("base64url"),
          admissionCredential: "pszproc_" + randomBytes(32).toString("base64url"),
        });
        if (server === "registration_conflict") fail("API role could not provision a termination test server.");
        if (await registry.markDraining(server.serverInstanceId) !== "draining") {
          fail("API role could not drain a termination test server.");
        }
        const termination = await registry.markTerminated(server.serverInstanceId);
        if (typeof termination === "string" || termination.status !== "termination_queued") {
          fail("API role could not enqueue a provider termination operation.");
        }
        providerTerminationOperationId = termination.operationId;
      }

      if (role.login === "psz_ci_api") {
        const registry = new PostgresDedicatedServerRegistry(pool);
        const matchServer = await registry.provision({
          registrationRequestId: createUuid(),
          providerServerId: "ci-match-server-" + createUuid(),
          region: "europe",
          buildId: "ci-role-probe",
          gamePort: 27018,
          maxPlayers: 10,
          heartbeatToken: "pszsrv_" + randomBytes(32).toString("base64url"),
          admissionCredential: "pszproc_" + randomBytes(32).toString("base64url"),
        });
        if (matchServer === "registration_conflict") fail("API role could not provision a matchmaking capacity server.");
        const heartbeat = await registry.heartbeat(
          matchServer.heartbeatToken,
          matchServer.admissionCredential,
          { processGeneration: 1, sequence: 0, status: "ready", currentPlayers: 0 },
        );
        if (heartbeat.status !== "accepted" || heartbeat.serverStatus !== "ready") {
          fail("API role could not make a matchmaking capacity server ready.");
        }
        lifecycleHeartbeatToken = matchServer.heartbeatToken;
        lifecycleProcessCredential = matchServer.admissionCredential;
      }

      if (role.login === "psz_ci_matchmaking") {
        const matchStore = new PostgresMatchmakingMatchStore(pool);
        const formed = await matchStore.formReadyMatches(1);
        if (formed !== 1) fail("Matchmaking worker could not form one complete Mutation Wars 5v5 match.");
        const claimedMatches = await matchStore.claimPendingMatches({
          workerId: createUuid(),
          claimRequestId: createUuid(),
          limit: 1,
          leaseSeconds: 120,
        });
        if (claimedMatches.length !== 1 || claimedMatches[0].players.length !== 10) {
          fail("Matchmaking worker could not claim the complete ten-player match.");
        }
        const match = claimedMatches[0];
        const allocationStore = new PostgresMatchAllocationStore(pool, 30);
        const allocationCommand = {
          matchId: match.matchId,
          leaseToken: match.leaseToken,
          region: match.region,
          buildId: match.buildId,
          accountIds: match.players.map(player => player.accountId),
          allocationRequestIds: match.players.map(player => player.allocationRequestId),
          expiresAtSeconds: match.allocationExpiresAtSeconds,
        };

        // Exercise the authenticated API allocation path with the restricted
        // API login, then verify the matchmaking worker's exact retry remains safe.
        const apiPool = createRolePool("psz_ci_api", 2);
        try {
          const apiAllocationStore = new PostgresMatchAllocationStore(apiPool, 30);
          const allocation = await apiAllocationStore.allocateMatch(allocationCommand);
          if (allocation.status !== "allocated") fail("API role could not atomically allocate the full match to a ready server.");
          const workerRetry = await allocationStore.allocateMatch(allocationCommand);
          if (workerRetry.status !== "allocated" || workerRetry.serverInstanceId !== allocation.serverInstanceId) {
            fail("Matchmaking worker could not safely recover the API allocation as an exact retry.");
          }
          if (!(await matchStore.completeAllocation(match.matchId, match.leaseToken, allocation.serverInstanceId))) {
            fail("Matchmaking worker could not complete the allocation with its live lease.");
          }

          // Exercise reservation creation and one-time grant redemption through
          // the same restricted API login, against the real allocation above.
          const api = new PostgresAdmissionStore(apiPool);
          const player = match.players[0];
          const allocationRequestId = player.allocationRequestId;
          const generationResult = await apiPool.query(
            "SELECT process_generation FROM server_instances WHERE server_instance_id = $1::uuid",
            [allocation.serverInstanceId],
          );
          const processGeneration = Number(generationResult.rows[0]?.process_generation);
          if (!Number.isSafeInteger(processGeneration) || processGeneration < 1) {
            fail("API role could not read the allocated server process generation.");
          }
          const reservationId = createUuid();
          const grantId = createUuid();
          const expiresAtSeconds = Math.min(
            match.allocationExpiresAtSeconds,
            Math.floor(Date.now() / 1000) + 60,
          );
          const createdReservation = await api.createOrGetReservation({
            reservationId,
            allocationRequestId,
            accountId: player.accountId,
            matchId: match.matchId,
            serverInstanceId: allocation.serverInstanceId,
            serverProcessGeneration: processGeneration,
            expiresAtSeconds,
          }, randomBytes(32).toString("hex"), "ci-protected-admission-grant");
          if (createdReservation.status !== "created") {
            fail("API role could not persist a reservation for a live match allocation.");
          }
          const consumeCommand = {
            grantId,
            accountId: player.accountId,
            matchId: match.matchId,
            serverInstanceId: allocation.serverInstanceId,
            serverProcessGeneration: processGeneration,
            reservationId,
            grantExpiresAtSeconds: expiresAtSeconds,
            nowSeconds: Math.floor(Date.now() / 1000),
          };
          const redemptions = await Promise.all([
            api.consumeGrant(consumeCommand),
            api.consumeGrant(consumeCommand),
          ]);
          const redemptionStatuses = redemptions.map(result => result.status).sort();
          if (redemptionStatuses[0] !== "already_consumed" || redemptionStatuses[1] !== "consumed") {
            fail("Concurrent admission redemption did not produce exactly one consume and one replay rejection.");
          }

          if (!lifecycleHeartbeatToken || !lifecycleProcessCredential) {
            fail("Match lifecycle server credentials were not captured.");
          }
          const lifecycle = new PostgresMatchLifecycleStore(apiPool, 30);
          const staleProcessStart = await lifecycle.recordLifecycleEvent(
            lifecycleHeartbeatToken,
            lifecycleProcessCredential,
            { matchId: match.matchId, processGeneration: processGeneration + 1, sequence: 1, event: "started" },
          );
          if (staleProcessStart.status !== "stale_process") {
            fail("Match lifecycle accepted a command from a stale server process generation.");
          }
          const started = await lifecycle.recordLifecycleEvent(
            lifecycleHeartbeatToken,
            lifecycleProcessCredential,
            { matchId: match.matchId, processGeneration, sequence: 1, event: "started" },
          );
          if (started.status !== "accepted" || started.event !== "started" || started.idempotent) {
            fail("API role could not start the allocated match lifecycle.");
          }
          const startRetry = await lifecycle.recordLifecycleEvent(
            lifecycleHeartbeatToken,
            lifecycleProcessCredential,
            { matchId: match.matchId, processGeneration, sequence: 1, event: "started" },
          );
          if (startRetry.status !== "accepted" || startRetry.event !== "started" || !startRetry.idempotent) {
            fail("Match lifecycle did not recognize an idempotent start retry.");
          }
          const renewed = await lifecycle.recordLifecycleEvent(
            lifecycleHeartbeatToken,
            lifecycleProcessCredential,
            { matchId: match.matchId, processGeneration, sequence: 2, event: "renew" },
          );
          if (renewed.status !== "accepted" || renewed.event !== "renewed" || renewed.idempotent) {
            fail("API role could not renew all ten match allocations.");
          }
          const oldSequenceReplay = await lifecycle.recordLifecycleEvent(
            lifecycleHeartbeatToken,
            lifecycleProcessCredential,
            { matchId: match.matchId, processGeneration, sequence: 1, event: "started" },
          );
          if (oldSequenceReplay.status !== "replayed") {
            fail("Match lifecycle accepted an older sequence after a newer event.");
          }
          const completed = await lifecycle.recordLifecycleEvent(
            lifecycleHeartbeatToken,
            lifecycleProcessCredential,
            { matchId: match.matchId, processGeneration, sequence: 3, event: "completed", outcome: "team_0_win" },
          );
          if (completed.status !== "accepted" || completed.event !== "completed" || completed.idempotent) {
            fail("API role could not atomically complete the match and release its allocations.");
          }
          const completionRetry = await lifecycle.recordLifecycleEvent(
            lifecycleHeartbeatToken,
            lifecycleProcessCredential,
            { matchId: match.matchId, processGeneration, sequence: 3, event: "completed", outcome: "team_0_win" },
          );
          if (completionRetry.status !== "accepted" || completionRetry.event !== "completed" || !completionRetry.idempotent) {
            fail("API role could not safely recognize an idempotent match completion retry.");
          }
        } finally {
          await apiPool.end();
        }

        const store = new PostgresProviderProvisioningStore(pool);
        const created = await store.createIntent({
          idempotencyKey: createUuid(),
          spec: {
            region: "europe",
            buildId: "ci-role-probe",
            gamePort: 27015,
            maxPlayers: 10,
            machineType: "ci-small",
            imageId: "ci-image",
          },
        });
        if (created.status !== "created") fail("Matchmaking role could not create a provisioning intent.");
        provisioningIntent = created.intent;
      }

      if (role.login === "psz_ci_provisioning") {
        if (!provisioningIntent) fail("Provisioning intent fixture was not created by the matchmaking role.");
        const store = new PostgresProviderProvisioningStore(pool);
        provisioningOperationId = provisioningIntent.operationId;
        providerServerId = "ci-provider-" + createUuid();

        const firstClaim = await store.claim({
          workerId: createUuid(),
          operationId: provisioningOperationId,
          leaseSeconds: 120,
        });
        if (firstClaim.length !== 1) fail("Provisioning worker role could not claim its operation.");
        const firstLease = firstClaim[0];
        if (!(await store.markResourceMayExist({
          operationId: firstLease.operationId,
          leaseToken: firstLease.leaseToken,
        }))) fail("Provisioning worker role could not persist the resource-may-exist marker.");

        if (!(await store.recordResource({
          operationId: firstLease.operationId,
          leaseToken: firstLease.leaseToken,
          providerServerId,
          providerMetadata: {
            psz_operation_id: provisioningOperationId,
            psz_managed_by: "plague-strike",
          },
        }))) fail("Provisioning worker role could not persist the provider resource result.");

        const secondClaim = await store.claim({
          workerId: createUuid(),
          operationId: provisioningOperationId,
          leaseSeconds: 120,
        });
        if (secondClaim.length !== 1) fail("Provisioning worker role could not reclaim the resource-created operation.");

        const registrationStore = new PostgresServerRegistrationStore(pool, registrationEncryptionKey);
        const registration = await registrationStore.enqueue({
          providerServerId,
          region: "europe",
          buildId: "ci-role-probe",
          gamePort: 27016,
          maxPlayers: 10,
        });
        if (registration.status !== "queued") fail("Provisioning worker role could not enqueue server registration.");
        registrationRequestId = registration.registrationRequestId;
        if (!(await store.recordRegistration({
          operationId: provisioningOperationId,
          leaseToken: secondClaim[0].leaseToken,
          registrationRequestId,
        }))) fail("Provisioning worker role could not persist the registration handoff.");
      }

      if (role.login === "psz_ci_provider_ops" || role.login === "psz_ci_registration") {
        const registry = new PostgresProviderWorkerRegistry(pool);
        const workerId = createUuid();
        await registry.start(workerId);
        await registry.heartbeat(workerId, "healthy");
        await registry.stop(workerId);
      }

      if (role.login === "psz_ci_provider_ops") {
        if (!providerTerminationOperationId) fail("API termination operation fixture was not created.");
        const store = new PostgresProviderOperationStore(pool);
        const claimed = await store.claim({ workerId: createUuid(), limit: 1, leaseSeconds: 120 });
        const operation = claimed.find(item => item.operationId === providerTerminationOperationId);
        if (!operation) fail("Provider-operation worker could not claim the termination operation.");
        if (!(await store.complete(operation.operationId, operation.leaseToken))) {
          fail("Provider-operation worker could not complete its fenced termination operation.");
        }
      }

      if (role.login === "psz_ci_registration") {
        if (!registrationRequestId) fail("Registration request fixture was not created by the provisioning role.");
        const registrationStore = new PostgresServerRegistrationStore(pool);
        const claimed = await registrationStore.claim({
          workerId: createUuid(),
          registrationRequestId,
          leaseSeconds: 120,
        });
        if (claimed.length !== 1) fail("Server-registration role could not claim its digest-only registration request.");

        const registry = new PostgresDedicatedServerRegistry(pool);
        const provisioned = await registry.provision(claimed[0]);
        if (provisioned === "registration_conflict") fail("Server-registration role could not create its server instance.");
        serverInstanceId = provisioned.serverInstanceId;
        const replayed = await registry.provision(claimed[0]);
        if (replayed === "registration_conflict" ||
            replayed.registration !== "replayed" ||
            replayed.serverInstanceId !== serverInstanceId) {
          fail("Server-registration role could not safely replay an identical digest-only registration.");
        }
        if (!(await registrationStore.complete(registrationRequestId, claimed[0].leaseToken, serverInstanceId))) {
          fail("Server-registration role could not complete the durable registration.");
        }
      }

      if (role.login === "psz_ci_bootstrap") {
        if (!provisioningOperationId || !registrationRequestId || !serverInstanceId) {
          fail("Completed provisioning and registration fixtures were not created.");
        }

        const provisioningPool = createRolePool("psz_ci_provisioning");
        try {
          const provisioningStore = new PostgresProviderProvisioningStore(provisioningPool);
          const claimedProvisioning = await provisioningStore.claim({
            workerId: createUuid(),
            operationId: provisioningOperationId,
            leaseSeconds: 120,
          });
          if (claimedProvisioning.length !== 1) fail("Provisioning worker could not reclaim registration-pending operation.");
          if (!(await provisioningStore.complete({
            operationId: provisioningOperationId,
            leaseToken: claimedProvisioning[0].leaseToken,
            serverInstanceId,
          }))) fail("Provisioning worker could not complete the server registration handoff.");
        } finally {
          await provisioningPool.end();
        }

        const bootstrapRegistrationStore = new PostgresServerRegistrationStore(pool, registrationEncryptionKey);
        const bootstrapMaterial = await bootstrapRegistrationStore.getBootstrapMaterial({
          registrationRequestId,
          serverInstanceId,
          processGeneration: 1,
        });
        if (!bootstrapMaterial) fail("Bootstrap role could not retrieve verified credentials after digest-only registration.");
        heartbeatToken = bootstrapMaterial.heartbeatToken;
        admissionCredential = bootstrapMaterial.admissionCredential;

        const bootstrapStore = new PostgresServerProcessBootstrapStore(pool);
        const enqueued = await bootstrapStore.enqueueCompletedProvisioning(10);
        if (enqueued !== 1) fail("Process-bootstrap worker could not enqueue the completed provisioning.");
        const firstClaim = await bootstrapStore.claim({ workerId: createUuid(), limit: 1, leaseSeconds: 120 });
        if (firstClaim.length !== 1) fail("Process-bootstrap worker could not claim the bootstrap operation.");
        const bootstrapOperation = firstClaim[0];
        if (!(await bootstrapStore.recordSecretsDelivered({
          operationId: bootstrapOperation.operationId,
          leaseToken: bootstrapOperation.leaseToken,
          receiptId: "ci-secret-delivery",
          processGeneration: bootstrapOperation.processGeneration,
        }))) fail("Process-bootstrap worker could not persist secret delivery.");

        const secondClaim = await bootstrapStore.claim({
          workerId: createUuid(),
          operationId: bootstrapOperation.operationId,
          limit: 1,
          leaseSeconds: 120,
        });
        if (secondClaim.length !== 1) fail("Process-bootstrap worker could not reclaim after secret delivery.");
        if (!(await bootstrapStore.recordStartRequested({
          operationId: bootstrapOperation.operationId,
          leaseToken: secondClaim[0].leaseToken,
          receiptId: "ci-start-receipt",
          processGeneration: bootstrapOperation.processGeneration,
        }))) fail("Process-bootstrap worker could not persist the start receipt.");

        const apiPool = createRolePool("psz_ci_api");
        try {
          const heartbeat = await new PostgresDedicatedServerRegistry(apiPool).heartbeat(
            heartbeatToken,
            admissionCredential,
            {
              processGeneration: bootstrapOperation.processGeneration,
              sequence: 0,
              status: "ready",
              currentPlayers: 0,
            },
          );
          if (heartbeat.status !== "accepted" || heartbeat.serverStatus !== "ready") {
            fail("API role could not accept the post-start process heartbeat.");
          }
        } finally {
          await apiPool.end();
        }

        const finalClaim = await bootstrapStore.claim({
          workerId: createUuid(),
          operationId: bootstrapOperation.operationId,
          limit: 1,
          leaseSeconds: 120,
        });
        if (finalClaim.length !== 1) fail("Process-bootstrap worker could not reclaim after the ready heartbeat.");
        if (!(await bootstrapStore.markReady({
          operationId: bootstrapOperation.operationId,
          leaseToken: finalClaim[0].leaseToken,
        }))) fail("Process-bootstrap worker could not mark the exact live process generation ready.");
      }

      if (role.login === "psz_ci_inventory") {
        if (!inventoryTestAccountId) fail("API role did not create the inventory worker account fixture.");
        const cosmetic = await admin.query(
          "SELECT cosmetic_id FROM cosmetic_definitions WHERE is_active = TRUE ORDER BY cosmetic_id LIMIT 1",
        );
        if (!cosmetic.rowCount) fail("No active cosmetic definition exists for the inventory worker probe.");
        const lockProbe = await pool.query(
          "SELECT public.psz_inventory_lock_active_cosmetic_definition($1) AS is_active",
          [cosmetic.rows[0].cosmetic_id],
        );
        if (lockProbe.rows[0]?.is_active !== true) {
          fail("Dedicated inventory role could not execute the catalog activation lock function.");
        }
        const nonceStore = new PostgresServiceRequestNonceStore(pool);
        const inventoryNonce = createUuid();
        const inventoryNonceExpiry = Math.floor(Date.now() / 1000) + 60;
        if (!(await nonceStore.claim("ci-inventory-worker", inventoryNonce, inventoryNonceExpiry))) {
          fail("Dedicated inventory role could not claim an HMAC request nonce.");
        }
        if (await nonceStore.claim("ci-inventory-worker", inventoryNonce, inventoryNonceExpiry)) {
          fail("Dedicated inventory role accepted a replayed HMAC request nonce.");
        }
        const inventoryStore = new PostgresPlayerInventoryStore(pool);
        const itemKey = "ci:inventory-role:" + createUuid();
        const grant = await inventoryStore.grant({
          idempotencyKey: itemKey,
          accountId: inventoryTestAccountId,
          cosmeticId: cosmetic.rows[0].cosmetic_id,
          origin: "compensation",
          actorKind: "system",
          actorId: "ci-inventory-role",
          reasonCode: "ci_role_probe",
        });
        if (grant.status !== "granted" && grant.status !== "replayed") {
          fail("Dedicated inventory role could not grant a PSZ-owned item: " + grant.status);
        }
        const grantReplay = await inventoryStore.grant({
          idempotencyKey: itemKey,
          accountId: inventoryTestAccountId,
          cosmeticId: cosmetic.rows[0].cosmetic_id,
          origin: "compensation",
          actorKind: "system",
          actorId: "ci-inventory-role",
          reasonCode: "ci_role_probe",
        });
        if (grantReplay.status !== "replayed" || grantReplay.itemInstanceId !== grant.itemInstanceId) {
          fail("Dedicated inventory role could not read an exact grant replay from the immutable operation ledger.");
        }

        await expectPermissionDenied(
          pool,
          "UPDATE public.player_inventory_items SET state = 'locked', version = version + 1, updated_at = clock_timestamp() " +
          "WHERE item_instance_id = '" + grant.itemInstanceId + "'::uuid",
          "Grant-only inventory worker lifecycle update",
        );



        // Exercise the actual HTTP -> HMAC -> PostgreSQL nonce -> command gateway -> inventory store path
        // while connected as the restricted inventory runtime login.
        const workerSecret = randomBytes(32).toString("hex");
        const readerSecret = randomBytes(32).toString("hex");
        const workerSigner = createServiceRequestSigner({ keyId: "ci-inventory-worker", secret: workerSecret });
        const readerSigner = createServiceRequestSigner({ keyId: "ci-inventory-reader", secret: readerSecret });
        const authenticator = createServiceRequestAuthenticator({
          keys: {
            "ci-inventory-worker": {
              secret: workerSecret,
              principalId: "ci-inventory-worker",
              permissions: ["inventory:command", "inventory:grant:reward"],
            },
            "ci-inventory-reader": {
              secret: readerSecret,
              principalId: "ci-inventory-reader",
              permissions: ["inventory:command"],
            },
          },
          nonceStore,
        });
        const gateway = createPlayerInventoryCommandGateway({
          authenticator,
          store: inventoryStore,
          principalPolicies: {
            "ci-inventory-worker": {
              actorKind: "system",
              grantOrigins: ["reward"],
              canRevoke: false,
            },
          },
        });
        const commandServer = createInventoryCommandHttpServer({ gateway });
        commandServer.listen(0, "127.0.0.1");
        await once(commandServer, "listening");
        try {
          const address = commandServer.address();
          if (!address || typeof address === "string") fail("Inventory command HTTP server did not bind a TCP address.");
          const endpoint = "http://127.0.0.1:" + address.port + "/internal/inventory/commands";
          const commandKey = "ci:inventory:http:" + createUuid();
          const commandBody = JSON.stringify({
            operation: "grant",
            idempotencyKey: commandKey,
            accountId: inventoryTestAccountId,
            cosmeticId: cosmetic.rows[0].cosmetic_id,
            origin: "reward",
            reasonCode: "ci_http_worker",
          });
          const signed = workerSigner.sign({
            method: "POST",
            path: "/internal/inventory/commands",
            body: commandBody,
          });
          const headers = {
            "content-type": "application/json",
            "x-psz-service-key-id": signed.keyId,
            "x-psz-service-timestamp": signed.timestamp,
            "x-psz-service-nonce": signed.nonce,
            "x-psz-service-signature": signed.signature,
          };
          const response = await fetch(endpoint, { method: "POST", headers, body: commandBody });
          if (response.status !== 200) fail("Signed inventory HTTP grant failed with status " + response.status + ".");
          const responseBody = await response.json();
          if (responseBody?.status !== "granted" || typeof responseBody.itemInstanceId !== "string") {
            fail("Signed inventory HTTP grant returned an invalid result.");
          }
          const replay = await fetch(endpoint, { method: "POST", headers, body: commandBody });
          if (replay.status !== 409) fail("Inventory HTTP worker did not reject a replayed nonce.");

          const readerBody = JSON.stringify({
            operation: "grant",
            idempotencyKey: "ci:inventory:reader:" + createUuid(),
            accountId: inventoryTestAccountId,
            cosmeticId: cosmetic.rows[0].cosmetic_id,
            origin: "reward",
            reasonCode: "ci_reader_denied",
          });
          const readerSigned = readerSigner.sign({
            method: "POST",
            path: "/internal/inventory/commands",
            body: readerBody,
          });
          const denied = await fetch(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-psz-service-key-id": readerSigned.keyId,
              "x-psz-service-timestamp": readerSigned.timestamp,
              "x-psz-service-nonce": readerSigned.nonce,
              "x-psz-service-signature": readerSigned.signature,
            },
            body: readerBody,
          });
          if (denied.status !== 403) fail("Inventory HTTP worker did not deny a principal without an explicit policy.");

          const cleanup = await new PostgresPlayerInventoryStore(admin).revoke({
            idempotencyKey: commandKey + ":cleanup",
            itemInstanceId: responseBody.itemInstanceId,
            accountId: inventoryTestAccountId,
            actorKind: "admin",
            actorId: "ci-inventory-http-cleanup",
            reasonCode: "ci_http_cleanup",
          });
          if (cleanup.status !== "revoked" && cleanup.status !== "replayed") {
            fail("Inventory HTTP integration fixture could not be cleaned up.");
          }
        } finally {
          await new Promise(resolveClose => commandServer.close(() => resolveClose()));
        }
      }

      if (role.login === "psz_ci_maintenance") {
        await inspectMaintenance(pool);
        const lockHolderPool = createRolePool("psz_ci_maintenance");
        const lockClient = await lockHolderPool.connect();
        try {
          await lockClient.query("BEGIN");
          await lockClient.query(
            "SELECT pg_advisory_xact_lock(hashtextextended('psz:maintenance:service_request_nonces', 0))",
          );
          const skippedCleanup = await runMaintenance(pool, { batchSize: 1, maxBatchesPerTask: 1 });
          const skippedTask = skippedCleanup.find(item => item.key === "service_request_nonces");
          const stillPresent = await admin.query(
            "SELECT count(*)::int AS count FROM service_request_nonces WHERE principal_id = $1 AND nonce = $2",
            [cleanupProbePrincipal, cleanupProbeNonce],
          );
          if (skippedTask?.deletedRows !== 0 || stillPresent.rows[0]?.count !== 1) {
            fail("Maintenance cleanup did not skip a task whose advisory lock was held by another worker.");
          }
          await lockClient.query("COMMIT");

          const resumedCleanup = await runMaintenance(pool, { batchSize: 1, maxBatchesPerTask: 1 });
          const resumedTask = resumedCleanup.find(item => item.key === "service_request_nonces");
          const removed = await admin.query(
            "SELECT count(*)::int AS count FROM service_request_nonces WHERE principal_id = $1 AND nonce = $2",
            [cleanupProbePrincipal, cleanupProbeNonce],
          );
          if (resumedTask?.deletedRows !== 1 || removed.rows[0]?.count !== 0) {
            fail("Maintenance cleanup did not delete the expired row after the advisory lock was released.");
          }
        } finally {
          try {
            await lockClient.query("ROLLBACK");
          } catch {}
          lockClient.release();
          await lockHolderPool.end();
        }
        await inspectDedicatedServerMaintenance(pool, 3600, 3600);
        await runDedicatedServerMaintenance(pool, {
          staleAfterSeconds: 3600,
          provisioningTimeoutSeconds: 3600,
          limit: 1,
        });
        await inspectExpiredMatchLeaseRecovery(pool, 1);
        await runExpiredMatchLeaseRecovery(pool, 1);
      }
      process.stdout.write(`PASS ${role.login}: exact table grants, no DDL/ownership/sequence access.\n`);
    } finally {
      await pool.end();
    }
  }

  await admin.query("DROP FUNCTION public.psz_migrator_default_function()");
  await admin.query("DROP SEQUENCE public.psz_migrator_default_sequence_probe");
  await admin.query("DROP TABLE public.psz_migrator_default_privilege_probe");
}

main()
  .catch(error => {
    process.stderr.write((error instanceof Error ? error.stack : String(error)) + "\n");
    process.exitCode = 1;
  })
  .finally(async () => admin.end());
