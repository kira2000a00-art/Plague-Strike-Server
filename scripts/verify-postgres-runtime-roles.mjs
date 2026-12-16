import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PostgresSteamAccountStore } from "../dist/postgres-steam-account-store.js";
import { PostgresSessionStore } from "../dist/postgres-session-store.js";
import { PostgresMatchmakingTicketStore } from "../dist/postgres-matchmaking-ticket-store.js";
import { PostgresServiceRequestNonceStore } from "../dist/postgres-service-request-nonce-store.js";
import { PostgresMobileAuthChallengeStore } from "../dist/postgres-mobile-auth-challenge-store.js";
import { PostgresSessionRateLimiter } from "../dist/postgres-session-rate-limiter.js";
import { PostgresSteamAuthRateLimiter } from "../dist/postgres-steam-auth-rate-limiter.js";
import { PostgresAccountLinkRateLimiter } from "../dist/postgres-account-link-rate-limiter.js";

import { PostgresProviderWorkerRegistry } from "../dist/postgres-provider-worker-registry.js";
import { PostgresProviderProvisioningStore } from "../dist/postgres-provider-provisioning-store.js";
import { PostgresServerRegistrationStore } from "../dist/postgres-server-registration-store.js";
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
  "psz_runtime_process_bootstrap_worker",
  "psz_runtime_maintenance",
];

const roles = [
  {
    login: "psz_ci_api",
    group: "psz_runtime_api",
    allow: {
      accounts: ["INSERT"],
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
      server_instances: ["SELECT", "INSERT", "UPDATE"],
      match_allocations: ["SELECT", "INSERT", "UPDATE"],
      admission_reservations: ["SELECT", "INSERT", "UPDATE"],
      consumed_admission_grants: ["INSERT"],
      matchmaking_tickets: ["SELECT", "INSERT", "UPDATE"],
      matchmaking_matches: ["SELECT", "UPDATE"],
      matchmaking_match_players: ["SELECT"],
      matchmaking_match_results: ["SELECT", "INSERT"],
      provider_operations: ["SELECT", "INSERT", "UPDATE"],
      provider_operation_admin_audit: ["INSERT"],
      provider_worker_instances: ["SELECT"],
      provider_provisioning_operations: ["SELECT", "UPDATE"],
      provider_provisioning_admin_audit: ["INSERT"],
      server_process_bootstrap_operations: ["SELECT"],
      server_registration_outbox: ["SELECT"],
    },
  },
  {
    login: "psz_ci_matchmaking",
    group: "psz_runtime_matchmaking_worker",
    allow: {
      matchmaking_tickets: ["SELECT", "UPDATE"],
      matchmaking_matches: ["SELECT", "INSERT", "UPDATE"],
      matchmaking_match_players: ["SELECT", "INSERT"],
      match_allocations: ["SELECT", "INSERT", "UPDATE"],
      server_instances: ["SELECT", "UPDATE"],
      provider_provisioning_operations: ["SELECT", "INSERT"],
    },
  },
  {
    login: "psz_ci_provider_ops",
    group: "psz_runtime_provider_operation_worker",
    allow: {
      provider_operations: ["SELECT", "UPDATE"],
      provider_worker_instances: ["SELECT", "INSERT", "UPDATE"],
    },
  },
  {
    login: "psz_ci_provisioning",
    group: "psz_runtime_provisioning_worker",
    allow: {
      provider_provisioning_operations: ["SELECT", "UPDATE"],
      server_registration_outbox: ["SELECT", "INSERT", "UPDATE"],
    },
  },
  {
    login: "psz_ci_registration",
    group: "psz_runtime_server_registration_worker",
    allow: {
      server_registration_outbox: ["SELECT", "UPDATE"],
      server_instances: ["SELECT", "INSERT", "UPDATE"],
      provider_provisioning_operations: ["SELECT"],
      provider_worker_instances: ["SELECT", "INSERT", "UPDATE"],
    },
  },
  {
    login: "psz_ci_bootstrap",
    group: "psz_runtime_process_bootstrap_worker",
    allow: {
      server_process_bootstrap_operations: ["SELECT", "INSERT", "UPDATE"],
      provider_provisioning_operations: ["SELECT"],
      server_registration_outbox: ["SELECT"],
      server_instances: ["SELECT"],
    },
  },
  {
    login: "psz_ci_maintenance",
    group: "psz_runtime_maintenance",
    allow: {
      service_request_nonces: ["SELECT", "UPDATE", "DELETE"],
      steam_auth_rate_limit_buckets: ["SELECT", "UPDATE", "DELETE"],
      session_rate_limit_buckets: ["SELECT", "UPDATE", "DELETE"],
      account_link_rate_limit_buckets: ["SELECT", "UPDATE", "DELETE"],
      account_identity_link_challenges: ["SELECT", "UPDATE", "DELETE"],
      account_identity_unlink_challenges: ["SELECT", "UPDATE", "DELETE"],
      mobile_auth_challenges: ["SELECT", "UPDATE", "DELETE"],
      account_sessions: ["SELECT", "UPDATE", "DELETE"],
      server_instances: ["SELECT", "UPDATE"],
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

async function expectPermissionDenied(pool, sql, label) {
  try {
    await pool.query(sql);
    fail(label + " unexpectedly succeeded.");
  } catch (error) {
    if (error?.code !== "42501") throw error;
  }
}

async function main() {
  let provisioningIntent = null;
  let registrationRequestId = null;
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
      "SELECT current_user, r.rolsuper, r.rolcreatedb, r.rolcreaterole, " +
      "has_schema_privilege(current_user, 'public', 'CREATE') AS can_create " +
      "FROM pg_roles r WHERE r.rolname = current_user",
    );
    const m = identity.rows[0];
    if (!m || m.current_user !== "psz_migrator" || m.rolsuper || m.rolcreatedb || m.rolcreaterole || !m.can_create) {
      fail("Migration role must own the migrated schema objects, have public CREATE, and have no superuser/CREATEDB/CREATEROLE attributes.");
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
  } finally {
    await migrator.end();
  }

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

      const accountIdColumnSelect = await pool.query(
        "SELECT has_column_privilege(current_user, 'public.accounts', 'account_id', 'SELECT') AS allowed",
      );
      if (accountIdColumnSelect.rows[0].allowed !== (role.login === "psz_ci_api")) {
        fail(role.login + " has unexpected SELECT privilege on accounts.account_id.");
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

        const ticketStore = new PostgresMatchmakingTicketStore(pool, 180);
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

      if (role.login === "psz_ci_matchmaking") {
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
        const claimed = await store.claim({
          workerId: createUuid(),
          operationId: provisioningIntent.operationId,
          leaseSeconds: 120,
        });
        if (claimed.length !== 1) fail("Provisioning worker role could not claim its operation.");
        const operation = claimed[0];
        const marked = await store.markResourceMayExist({
          operationId: operation.operationId,
          leaseToken: operation.leaseToken,
        });
        if (!marked) fail("Provisioning worker role could not persist the resource-may-exist marker.");
        const deferred = await store.defer({
          operationId: operation.operationId,
          leaseToken: operation.leaseToken,
          delaySeconds: 60,
        });
        if (!deferred) fail("Provisioning worker role could not safely defer the claimed operation.");

        const registrationStore = new PostgresServerRegistrationStore(pool, registrationEncryptionKey);
        const registration = await registrationStore.enqueue({
          providerServerId: "ci-provider-" + createUuid(),
          region: "europe",
          buildId: "ci-role-probe",
          gamePort: 27016,
          maxPlayers: 10,
        });
        if (registration.status !== "queued") fail("Provisioning worker role could not enqueue server registration.");
        registrationRequestId = registration.command.registrationRequestId;
      }

      if (role.login === "psz_ci_provider_ops" || role.login === "psz_ci_registration") {
        const registry = new PostgresProviderWorkerRegistry(pool);
        const workerId = createUuid();
        await registry.start(workerId);
        await registry.heartbeat(workerId, "healthy");
        await registry.stop(workerId);
      }

      if (role.login === "psz_ci_registration") {
        if (!registrationRequestId) fail("Registration request fixture was not created by the provisioning role.");
        const registrationStore = new PostgresServerRegistrationStore(pool, registrationEncryptionKey);
        const claimed = await registrationStore.claim({
          workerId: createUuid(),
          registrationRequestId,
          leaseSeconds: 120,
        });
        if (claimed.length !== 1) fail("Server-registration role could not claim and decrypt its registration request.");
        const failed = await registrationStore.fail({
          registrationRequestId,
          leaseToken: claimed[0].leaseToken,
          errorCode: "ci_probe_retry",
          retryable: true,
          retryDelaySeconds: 60,
        });
        if (failed !== "retry_scheduled") fail("Server-registration role could not safely defer its claimed registration.");
      }

      if (role.login === "psz_ci_maintenance") {
        await inspectMaintenance(pool);
        await runMaintenance(pool, { batchSize: 1, maxBatchesPerTask: 1 });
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
}

main()
  .catch(error => {
    process.stderr.write((error instanceof Error ? error.stack : String(error)) + "\n");
    process.exitCode = 1;
  })
  .finally(async () => admin.end());
