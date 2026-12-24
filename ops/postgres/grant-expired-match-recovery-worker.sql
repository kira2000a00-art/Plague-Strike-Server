-- Provision only the privileges required by the continuous expired-match recovery worker.
-- Create a dedicated LOGIN role separately; never reuse the API, migration, or owner role.
-- Supply the role name for this session with:
--   PGOPTIONS="-c psz.expired_match_recovery_role=psz_expired_match_recovery" psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/postgres/grant-expired-match-recovery-worker.sql
-- The role must be LOGIN, NOINHERIT, and have no elevated role attributes or privileged memberships.

DO $grant_expired_match_recovery_worker$
DECLARE
  runtime_role name := nullif(current_setting('psz.expired_match_recovery_role', true), '')::name;
  role_attributes record;
BEGIN
  IF runtime_role IS NULL THEN
    RAISE EXCEPTION 'Set psz.expired_match_recovery_role to the pre-created dedicated worker role name';
  END IF;

  SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit
    INTO role_attributes
    FROM pg_roles
    WHERE rolname = runtime_role;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Recovery worker role % does not exist', runtime_role;
  END IF;

  IF NOT role_attributes.rolcanlogin OR role_attributes.rolsuper OR
     role_attributes.rolcreatedb OR role_attributes.rolcreaterole OR
     role_attributes.rolreplication OR role_attributes.rolbypassrls OR
     role_attributes.rolinherit THEN
    RAISE EXCEPTION 'Recovery worker role % must be LOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION and NOBYPASSRLS', runtime_role;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_auth_members
    WHERE pg_get_userbyid(member) = runtime_role::text
  ) THEN
    RAISE EXCEPTION 'Recovery worker role % must not be a member of any other role', runtime_role;
  END IF;

  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', runtime_role);

  EXECUTE format('GRANT SELECT (version, name) ON TABLE public.schema_migrations TO %I', runtime_role);

  EXECUTE format('GRANT SELECT (shard_id, owner_id, ownership_epoch, lease_expires_at) ON TABLE public.expired_match_recovery_shard_ownership TO %I', runtime_role);
  EXECUTE format('GRANT UPDATE (owner_id, ownership_epoch, lease_expires_at, updated_at) ON TABLE public.expired_match_recovery_shard_ownership TO %I', runtime_role);

  EXECUTE format('GRANT SELECT (shard_id, last_scan_id, scan_ceiling_id) ON TABLE public.expired_match_recovery_shard_cursor TO %I', runtime_role);
  EXECUTE format('GRANT UPDATE (last_scan_id, scan_ceiling_id, updated_at) ON TABLE public.expired_match_recovery_shard_cursor TO %I', runtime_role);

  EXECUTE format('GRANT SELECT (match_id, status, server_instance_id, allocation_expires_at, lease_expires_at, recovery_scan_id, recovery_shard_id) ON TABLE public.matchmaking_matches TO %I', runtime_role);
  EXECUTE format('GRANT UPDATE (status, server_instance_id, allocated_at, started_at, lease_expires_at, last_error_code, updated_at) ON TABLE public.matchmaking_matches TO %I', runtime_role);

  EXECUTE format('GRANT SELECT (server_instance_id, process_generation, status) ON TABLE public.server_instances TO %I', runtime_role);
  EXECUTE format('GRANT UPDATE (status, updated_at) ON TABLE public.server_instances TO %I', runtime_role);

  EXECUTE format('GRANT SELECT (match_id, account_id, allocation_request_id, server_instance_id, server_process_generation, status, expires_at) ON TABLE public.match_allocations TO %I', runtime_role);
  EXECUTE format('GRANT UPDATE (status) ON TABLE public.match_allocations TO %I', runtime_role);

  EXECUTE format('GRANT SELECT (match_id, server_instance_id, status, expires_at) ON TABLE public.admission_reservations TO %I', runtime_role);
  EXECUTE format('GRANT UPDATE (status, protected_grant_token) ON TABLE public.admission_reservations TO %I', runtime_role);

  EXECUTE format('GRANT SELECT (ticket_id, account_id, match_id, status) ON TABLE public.matchmaking_tickets TO %I', runtime_role);
  EXECUTE format('GRANT UPDATE (status, match_id, updated_at) ON TABLE public.matchmaking_tickets TO %I', runtime_role);

  EXECUTE format('GRANT SELECT (match_id, ticket_id, account_id, allocation_request_id) ON TABLE public.matchmaking_match_players TO %I', runtime_role);
END
$grant_expired_match_recovery_worker$;
