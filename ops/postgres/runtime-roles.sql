-- Runtime role model for Plague-Strike Zombie PostgreSQL.
-- Execute as a database administrator after applying the migrations.
-- Login passwords are intentionally not stored here; provision them out of band.

DO $role$
BEGIN
  CREATE ROLE psz_runtime_api NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $role$;
DO $role$
BEGIN
  CREATE ROLE psz_runtime_matchmaking_worker NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $role$;
DO $role$
BEGIN
  CREATE ROLE psz_runtime_provider_operation_worker NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $role$;
DO $role$
BEGIN
  CREATE ROLE psz_runtime_provisioning_worker NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $role$;
DO $role$
BEGIN
  CREATE ROLE psz_runtime_server_registration_worker NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $role$;
DO $role$
BEGIN
  CREATE ROLE psz_runtime_registration_backfill NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $role$;
DO $role$
BEGIN
  CREATE ROLE psz_runtime_process_bootstrap_worker NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $role$;
DO $role$
BEGIN
  CREATE ROLE psz_runtime_inventory_worker NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $role$;
DO $role$
BEGIN
  CREATE ROLE psz_runtime_maintenance NOLOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $role$;
DO $role$
BEGIN
  CREATE ROLE psz_migrator LOGIN;
EXCEPTION WHEN duplicate_object THEN NULL;
END $role$;

ALTER ROLE psz_runtime_api NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE psz_runtime_matchmaking_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE psz_runtime_provider_operation_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE psz_runtime_provisioning_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE psz_runtime_server_registration_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE psz_runtime_registration_backfill NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE psz_runtime_process_bootstrap_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE psz_runtime_inventory_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE psz_runtime_maintenance NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
ALTER ROLE psz_migrator LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
GRANT USAGE ON SCHEMA public TO
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
GRANT USAGE, CREATE ON SCHEMA public TO psz_migrator;

-- Reset direct table/sequence grants to these group roles before applying the
-- explicit allow-list below. This does not revoke grants inherited from other
-- role memberships; deployment must audit login-role memberships separately.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;

-- Explicitly reset every column-level privilege before the allow-list below.
-- This is intentionally redundant with the table-level reset and keeps the column boundary auditable.
REVOKE ALL (
  item_instance_id, account_id, cosmetic_id, ownership_authority, origin, state,
  provider_item_instance_id, provider_item_definition_id, grant_idempotency_key,
  version, created_at, updated_at
) ON TABLE public.player_inventory_items FROM
  PUBLIC,
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
REVOKE ALL (
  principal_id, nonce, expires_at, created_at
) ON TABLE public.service_request_nonces FROM
  PUBLIC,
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;

-- Reset column-level grants as well as table-level grants for the worker's
-- catalog and operation-ledger read surfaces.
REVOKE ALL (
  cosmetic_id, category, display_name, description, presentation_key,
  steam_market_eligible, is_active, created_at, updated_at
) ON TABLE public.cosmetic_definitions FROM
  PUBLIC,
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
REVOKE ALL (
  operation_id, idempotency_key, operation_type, request_payload,
  result_item_instance_id, actor_kind, actor_id, reason_code, created_at
) ON TABLE public.player_inventory_operations FROM
  PUBLIC,
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
REVOKE ALL (
  event_id, item_instance_id, account_id, event_type, actor_kind, actor_id,
  reason_code, idempotency_key, from_state, to_state, occurred_at, item_version
) ON TABLE public.player_inventory_events FROM
  PUBLIC,
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;

REVOKE ALL (
  principal_id, nonce, expires_at, created_at
) ON TABLE public.service_request_nonces FROM
  PUBLIC,
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;

-- API admission flow needs only the columns used by reservation issuance/redemption.
-- Keep the maintenance role's separate table-level recovery grants unchanged.
REVOKE ALL ON TABLE public.admission_reservations FROM psz_runtime_api;
REVOKE ALL (
  reservation_id, account_id, match_id, server_instance_id, status, expires_at,
  created_at, consumed_at, allocation_request_id, server_process_generation,
  issuance_fingerprint, protected_grant_token
) ON TABLE public.admission_reservations FROM
  PUBLIC,
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;

-- API server registry access is column-scoped. The API pool serves registration,
-- heartbeat, allocation, admission and lifecycle routes, so keep only their
-- explicitly queried/inserted/updated server-instance fields.
REVOKE ALL ON TABLE public.server_instances FROM psz_runtime_api;
REVOKE ALL (
  server_instance_id, provider_server_id, region, build_id, game_port, max_players,
  current_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash,
  created_at, updated_at, process_generation, admission_credential_hash,
  admission_credential_issued_at, registration_request_id
) ON TABLE public.server_instances FROM
  PUBLIC,
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;

-- Match allocations are readable/writable by the API only through the exact
-- columns used by allocation, admission lookup and server lifecycle operations.
REVOKE ALL ON TABLE public.match_allocations FROM psz_runtime_api;
REVOKE ALL (
  allocation_request_id, account_id, match_id, server_instance_id,
  server_process_generation, status, expires_at, created_at
) ON TABLE public.match_allocations FROM
  PUBLIC,
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;

-- The API needs row locks through its transaction/advisory-lock protocol, not UPDATE rights.
REVOKE UPDATE (provider_subject) ON TABLE public.account_platform_identities FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;

-- Runtime identities inherit no PUBLIC access to application objects. New
-- migration-owned objects also default to no grants for PUBLIC or runtime roles.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM PUBLIC;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC;
REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC;
-- Public-schema function EXECUTE is a strict allow-list: only the catalog lock
-- function is granted below, and only to the inventory worker.
REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;


-- The old API grant was removed when the guard moved behind the identity-delete trigger.
-- Revoke it explicitly so re-running this script removes previously applied EXECUTE access.
REVOKE ALL ON FUNCTION public.psz_account_has_steam_inventory(TEXT) FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
REVOKE ALL ON FUNCTION public.reject_steam_identity_delete_with_inventory() FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
REVOKE ALL ON FUNCTION public.require_linked_steam_identity_for_inventory() FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
REVOKE ALL ON FUNCTION public.reject_steam_inventory_lifecycle_mutation() FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
REVOKE ALL ON FUNCTION public.reject_player_inventory_identity_mutation() FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
REVOKE ALL ON FUNCTION public.reject_player_inventory_ledger_mutation() FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
REVOKE ALL ON FUNCTION public.require_player_inventory_state_event() FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
REVOKE ALL ON FUNCTION public.require_player_inventory_operation_consistency() FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
REVOKE ALL ON FUNCTION public.require_player_inventory_event_version() FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;

ALTER DEFAULT PRIVILEGES FOR ROLE psz_migrator
  REVOKE ALL ON TABLES FROM PUBLIC,
    psz_runtime_api, psz_runtime_matchmaking_worker, psz_runtime_provider_operation_worker,
    psz_runtime_provisioning_worker, psz_runtime_server_registration_worker,
    psz_runtime_process_bootstrap_worker, psz_runtime_registration_backfill, psz_runtime_maintenance, psz_runtime_inventory_worker;
ALTER DEFAULT PRIVILEGES FOR ROLE psz_migrator
  REVOKE ALL ON SEQUENCES FROM PUBLIC,
    psz_runtime_api, psz_runtime_matchmaking_worker, psz_runtime_provider_operation_worker,
    psz_runtime_provisioning_worker, psz_runtime_server_registration_worker,
    psz_runtime_process_bootstrap_worker, psz_runtime_registration_backfill, psz_runtime_maintenance, psz_runtime_inventory_worker;
-- Function EXECUTE is granted to PUBLIC by PostgreSQL's global default.
-- A schema-scoped REVOKE cannot subtract that global default, so revoke globally.
ALTER DEFAULT PRIVILEGES FOR ROLE psz_migrator
  REVOKE ALL ON FUNCTIONS FROM PUBLIC,
    psz_runtime_api, psz_runtime_matchmaking_worker, psz_runtime_provider_operation_worker,
    psz_runtime_provisioning_worker, psz_runtime_server_registration_worker,
    psz_runtime_process_bootstrap_worker, psz_runtime_registration_backfill, psz_runtime_maintenance, psz_runtime_inventory_worker;
ALTER DEFAULT PRIVILEGES FOR ROLE psz_migrator
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC,
    psz_runtime_api, psz_runtime_matchmaking_worker, psz_runtime_provider_operation_worker,
    psz_runtime_provisioning_worker, psz_runtime_server_registration_worker,
    psz_runtime_process_bootstrap_worker, psz_runtime_registration_backfill, psz_runtime_maintenance, psz_runtime_inventory_worker;

-- Inventory worker: trusted internal PSZ issuance only. No API/client role inherits this group.
GRANT SELECT (principal_id, nonce, expires_at)
  ON TABLE public.service_request_nonces TO psz_runtime_inventory_worker;
GRANT INSERT (principal_id, nonce, expires_at)
  ON TABLE public.service_request_nonces TO psz_runtime_inventory_worker;
GRANT UPDATE (expires_at) ON TABLE public.service_request_nonces TO psz_runtime_inventory_worker;
-- Reset prior catalog-lock grants before applying the single-function allow-list.
REVOKE ALL ON FUNCTION public.psz_inventory_lock_active_cosmetic_definition(TEXT) FROM
  psz_runtime_api,
  psz_runtime_matchmaking_worker,
  psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker,
  psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker,
  psz_runtime_registration_backfill,
  psz_runtime_maintenance,
  psz_runtime_inventory_worker;
GRANT EXECUTE ON FUNCTION public.psz_inventory_lock_active_cosmetic_definition(TEXT) TO psz_runtime_inventory_worker;
-- The Steam inventory boolean guard is called only by the SECURITY DEFINER identity-delete trigger.
-- No SELECT on owned items: this worker only creates PSZ grants; reads/revokes require another reviewed role.
GRANT INSERT (item_instance_id, account_id, cosmetic_id, origin, grant_idempotency_key)
  ON TABLE public.player_inventory_items TO psz_runtime_inventory_worker;
-- The current worker is grant-only. A future administrative revoke flow must use a separate DB role.
GRANT INSERT (
  event_id, item_instance_id, account_id, event_type, actor_kind, actor_id,
  reason_code, idempotency_key, to_state, item_version
) ON TABLE public.player_inventory_events TO psz_runtime_inventory_worker;
GRANT SELECT (idempotency_key, request_payload, result_item_instance_id)
  ON TABLE public.player_inventory_operations TO psz_runtime_inventory_worker;
GRANT INSERT (
  operation_id, idempotency_key, operation_type, request_payload,
  result_item_instance_id, actor_kind, actor_id, reason_code
) ON TABLE public.player_inventory_operations TO psz_runtime_inventory_worker;

-- API: public account/session/authentication and player admission surfaces,
-- plus the authenticated server-control/admin-recovery routes sharing its pool.
GRANT INSERT ON TABLE public.accounts TO psz_runtime_api;
GRANT SELECT (account_id) ON TABLE public.accounts TO psz_runtime_api;
GRANT SELECT ON TABLE public.cosmetic_categories, public.cosmetic_definitions TO psz_runtime_api;
GRANT SELECT, INSERT, DELETE ON TABLE public.account_platform_identities TO psz_runtime_api;
-- Identity row locking is serialized by the per-account advisory lock; API cannot rewrite provider subjects.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.account_identity_link_challenges TO psz_runtime_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.account_identity_unlink_challenges TO psz_runtime_api;
GRANT INSERT ON TABLE public.account_identity_audit_events TO psz_runtime_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.account_sessions TO psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.account_session_tokens TO psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.account_link_rate_limit_buckets TO psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.session_rate_limit_buckets TO psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.steam_auth_rate_limit_buckets TO psz_runtime_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.mobile_auth_challenges TO psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.service_request_nonces TO psz_runtime_api;
GRANT SELECT (
  server_instance_id, provider_server_id, region, build_id, game_port, max_players,
  current_players, status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash,
  created_at, updated_at, process_generation, admission_credential_hash, registration_request_id
) ON TABLE public.server_instances TO psz_runtime_api;
GRANT INSERT (
  server_instance_id, provider_server_id, region, build_id, game_port, max_players,
  heartbeat_token_hash, process_generation, admission_credential_hash,
  admission_credential_issued_at, registration_request_id
) ON TABLE public.server_instances TO psz_runtime_api;
GRANT UPDATE (
  status, heartbeat_sequence, last_heartbeat_at, heartbeat_token_hash, updated_at,
  current_players, process_generation, admission_credential_hash, admission_credential_issued_at
) ON TABLE public.server_instances TO psz_runtime_api;
GRANT SELECT (
  allocation_request_id, account_id, match_id, server_instance_id,
  server_process_generation, status, expires_at, created_at
) ON TABLE public.match_allocations TO psz_runtime_api;
GRANT INSERT (
  allocation_request_id, account_id, match_id, server_instance_id,
  server_process_generation, expires_at
) ON TABLE public.match_allocations TO psz_runtime_api;
GRANT UPDATE (status, expires_at) ON TABLE public.match_allocations TO psz_runtime_api;
GRANT SELECT (
  reservation_id, account_id, match_id, server_instance_id, status, expires_at,
  allocation_request_id, server_process_generation, issuance_fingerprint, protected_grant_token
) ON TABLE public.admission_reservations TO psz_runtime_api;
GRANT INSERT (
  reservation_id, allocation_request_id, account_id, match_id, server_instance_id,
  server_process_generation, expires_at, issuance_fingerprint, protected_grant_token
) ON TABLE public.admission_reservations TO psz_runtime_api;
GRANT UPDATE (status, consumed_at, protected_grant_token)
  ON TABLE public.admission_reservations TO psz_runtime_api;
GRANT INSERT ON TABLE public.consumed_admission_grants TO psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.matchmaking_tickets TO psz_runtime_api;
GRANT SELECT, UPDATE ON TABLE public.matchmaking_matches TO psz_runtime_api;
GRANT SELECT ON TABLE public.matchmaking_match_players TO psz_runtime_api;
GRANT SELECT, INSERT ON TABLE public.matchmaking_match_results TO psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.provider_operations TO psz_runtime_api;
REVOKE ALL ON TABLE public.provider_worker_instances FROM psz_runtime_api;
REVOKE ALL (
  worker_id, started_at, last_seen_at, stopped_at, health_status, last_error_code
) ON TABLE public.provider_worker_instances FROM PUBLIC,
  psz_runtime_api, psz_runtime_matchmaking_worker, psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker, psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker, psz_runtime_registration_backfill, psz_runtime_maintenance, psz_runtime_inventory_worker;
GRANT SELECT (last_seen_at, stopped_at)
  ON TABLE public.provider_worker_instances TO psz_runtime_api;
GRANT SELECT, UPDATE ON TABLE public.provider_provisioning_operations TO psz_runtime_api;
GRANT INSERT ON TABLE public.provider_provisioning_operator_audit TO psz_runtime_api;
GRANT SELECT ON TABLE public.server_process_bootstrap_operations TO psz_runtime_api;

-- Matchmaking worker: ticket queue, match formation, allocation and provisioning intent.
-- Matchmaking server selection, capacity planning, allocation and recovery use
-- this explicit server-instance read/write surface.
REVOKE ALL ON TABLE public.server_instances FROM psz_runtime_matchmaking_worker;
GRANT SELECT (
  server_instance_id, provider_server_id, region, build_id, max_players,
  current_players, status, last_heartbeat_at, process_generation
) ON TABLE public.server_instances TO psz_runtime_matchmaking_worker;
GRANT UPDATE (status, updated_at)
  ON TABLE public.server_instances TO psz_runtime_matchmaking_worker;
GRANT SELECT, UPDATE ON TABLE public.matchmaking_tickets TO psz_runtime_matchmaking_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.matchmaking_matches TO psz_runtime_matchmaking_worker;
GRANT SELECT, INSERT ON TABLE public.matchmaking_match_players TO psz_runtime_matchmaking_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE public.match_allocations TO psz_runtime_matchmaking_worker;
GRANT SELECT, INSERT ON TABLE public.provider_provisioning_operations TO psz_runtime_matchmaking_worker;

-- Provider termination worker. Its SQL store only reads claim/lease/summary fields
-- and mutates the queue state; immutable operation identity and retry-admin fields
-- are not writable by this worker.
REVOKE ALL ON TABLE public.provider_operations FROM psz_runtime_provider_operation_worker;
REVOKE ALL (
  operation_id, server_instance_id, provider_server_id, operation_type, status, attempts,
  available_at, worker_id, locked_by, locked_until, last_error_code, created_at, updated_at,
  completed_at, provider_confirmation_status, provider_confirmation_id, provider_confirmed_at
) ON TABLE public.provider_operations FROM PUBLIC,
  psz_runtime_api, psz_runtime_matchmaking_worker, psz_runtime_provider_operation_worker,
  psz_runtime_provisioning_worker, psz_runtime_server_registration_worker,
  psz_runtime_process_bootstrap_worker, psz_runtime_registration_backfill, psz_runtime_maintenance, psz_runtime_inventory_worker;
GRANT SELECT (
  operation_id, server_instance_id, provider_server_id, operation_type, status, attempts,
  available_at, locked_by, locked_until, created_at
) ON TABLE public.provider_operations TO psz_runtime_provider_operation_worker;
GRANT UPDATE (
  status, attempts, available_at, worker_id, locked_by, locked_until, last_error_code,
  updated_at, completed_at, provider_confirmation_status, provider_confirmation_id, provider_confirmed_at
) ON TABLE public.provider_operations TO psz_runtime_provider_operation_worker;
REVOKE ALL ON TABLE public.provider_worker_instances FROM
  psz_runtime_provider_operation_worker, psz_runtime_server_registration_worker;
GRANT SELECT (worker_id, stopped_at) ON TABLE public.provider_worker_instances TO
  psz_runtime_provider_operation_worker, psz_runtime_server_registration_worker;
GRANT INSERT (
  worker_id, started_at, last_seen_at, stopped_at, health_status, last_error_code
) ON TABLE public.provider_worker_instances TO
  psz_runtime_provider_operation_worker, psz_runtime_server_registration_worker;
GRANT UPDATE (last_seen_at, stopped_at, health_status, last_error_code)
  ON TABLE public.provider_worker_instances TO
  psz_runtime_provider_operation_worker, psz_runtime_server_registration_worker;

-- Provider provisioning worker creates and advances registration-outbox work.
GRANT SELECT, UPDATE ON TABLE public.provider_provisioning_operations TO psz_runtime_provisioning_worker;
GRANT SELECT ON TABLE public.server_registration_lifecycle_identity TO psz_runtime_api;
GRANT EXECUTE ON FUNCTION public.cancel_pending_server_registration(uuid) TO psz_runtime_api;
-- The lifecycle view is evaluated with the API role's privileges in CI/runtime.
-- Grant only its three non-secret source columns; ciphertext and digest columns remain denied.
GRANT SELECT (registration_request_id, provider_server_id, server_instance_id)
  ON TABLE public.server_registration_outbox TO psz_runtime_api;

GRANT SELECT (
  registration_request_id, provider_server_id, region, build_id, game_port, max_players,
  heartbeat_token_hash, admission_credential_hash, status, server_instance_id
) ON TABLE public.server_registration_outbox TO psz_runtime_provisioning_worker;
GRANT INSERT (
  registration_request_id, provider_server_id, region, build_id, game_port, max_players,
  heartbeat_token_ciphertext, admission_credential_ciphertext, heartbeat_token_hash, admission_credential_hash
) ON TABLE public.server_registration_outbox TO psz_runtime_provisioning_worker;

-- One-time backfill role: can read encrypted credentials and update only their digests.
-- It is separate from the normal registration and bootstrap workers.
REVOKE ALL ON TABLE public.server_registration_outbox FROM psz_runtime_registration_backfill;
REVOKE ALL (
  registration_request_id, created_at, heartbeat_token_ciphertext, admission_credential_ciphertext,
  heartbeat_token_hash, admission_credential_hash
) ON TABLE public.server_registration_outbox FROM psz_runtime_registration_backfill;
GRANT SELECT (
  registration_request_id, created_at, heartbeat_token_ciphertext, admission_credential_ciphertext,
  heartbeat_token_hash, admission_credential_hash
) ON TABLE public.server_registration_outbox TO psz_runtime_registration_backfill;
GRANT UPDATE (heartbeat_token_hash, admission_credential_hash)
  ON TABLE public.server_registration_outbox TO psz_runtime_registration_backfill;

-- Server registration worker reconciles registrations and reports its liveness.
GRANT SELECT (
  registration_request_id, provider_server_id, region, build_id, game_port, max_players,
  heartbeat_token_hash, admission_credential_hash, status, attempts,
  available_at, locked_until, created_at, locked_by
) ON TABLE public.server_registration_outbox TO psz_runtime_server_registration_worker;
GRANT UPDATE (
  status, attempts, worker_id, locked_by, locked_until, updated_at,
  server_instance_id, completed_at, last_error_code, available_at
) ON TABLE public.server_registration_outbox TO psz_runtime_server_registration_worker;
GRANT SELECT (
  server_instance_id, provider_server_id, region, build_id, game_port, max_players,
  heartbeat_token_hash, admission_credential_hash, process_generation, status, registration_request_id
) ON TABLE public.server_instances TO psz_runtime_server_registration_worker;
-- PostgreSQL requires UPDATE privilege on at least one column for SELECT ... FOR UPDATE.
-- The registration replay path only locks the row; it never changes server_instances.
GRANT UPDATE (updated_at) ON TABLE public.server_instances TO psz_runtime_server_registration_worker;


-- Process bootstrap worker advances bootstrap state after registration.
GRANT SELECT, INSERT, UPDATE ON TABLE public.server_process_bootstrap_operations TO psz_runtime_process_bootstrap_worker;
GRANT SELECT ON TABLE public.provider_provisioning_operations TO psz_runtime_process_bootstrap_worker;
GRANT SELECT (
  registration_request_id, provider_server_id, server_instance_id, status,
  heartbeat_token_ciphertext, admission_credential_ciphertext,
  heartbeat_token_hash, admission_credential_hash
) ON TABLE public.server_registration_outbox TO psz_runtime_process_bootstrap_worker;
GRANT SELECT (
  server_instance_id, status, last_heartbeat_at, process_generation,
  heartbeat_token_hash, admission_credential_hash
) ON TABLE public.server_instances TO psz_runtime_process_bootstrap_worker;

-- Maintenance is the only runtime identity allowed to delete retained data.
GRANT SELECT, DELETE ON TABLE public.service_request_nonces TO psz_runtime_maintenance;
GRANT SELECT, DELETE ON TABLE public.steam_auth_rate_limit_buckets TO psz_runtime_maintenance;
GRANT SELECT, DELETE ON TABLE public.session_rate_limit_buckets TO psz_runtime_maintenance;
GRANT SELECT, DELETE ON TABLE public.account_link_rate_limit_buckets TO psz_runtime_maintenance;
GRANT SELECT, DELETE ON TABLE public.account_identity_link_challenges TO psz_runtime_maintenance;
GRANT SELECT, DELETE ON TABLE public.account_identity_unlink_challenges TO psz_runtime_maintenance;
GRANT SELECT, DELETE ON TABLE public.mobile_auth_challenges TO psz_runtime_maintenance;
GRANT SELECT, DELETE ON TABLE public.account_sessions TO psz_runtime_maintenance;
-- Maintenance only inspects stale-server timestamps/state and the assigned
-- server generation during expired-match recovery; it changes status/timestamp.
REVOKE ALL ON TABLE public.server_instances FROM psz_runtime_maintenance;
GRANT SELECT (
  server_instance_id, status, last_heartbeat_at, created_at, process_generation
) ON TABLE public.server_instances TO psz_runtime_maintenance;
GRANT UPDATE (status, updated_at)
  ON TABLE public.server_instances TO psz_runtime_maintenance;
GRANT SELECT, UPDATE ON TABLE public.matchmaking_matches TO psz_runtime_maintenance;
GRANT SELECT ON TABLE public.matchmaking_match_players TO psz_runtime_maintenance;
GRANT SELECT, UPDATE ON TABLE public.matchmaking_tickets TO psz_runtime_maintenance;
GRANT SELECT, UPDATE ON TABLE public.match_allocations TO psz_runtime_maintenance;
GRANT SELECT, UPDATE ON TABLE public.admission_reservations TO psz_runtime_maintenance;
GRANT SELECT, UPDATE ON TABLE public.expired_match_recovery_cursor TO psz_runtime_maintenance;
