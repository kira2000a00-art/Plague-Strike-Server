-- Least-privilege grants for the Community Agent API.
-- Apply as a database administrator AFTER the reconciled Community Agent
-- migrations and canonical runtime role setup.
-- This file intentionally does not create roles or grant role membership.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'psz_runtime_api') THEN
    RAISE EXCEPTION 'required role psz_runtime_api does not exist';
  END IF;

  IF to_regclass('public.community_agent_pairing_challenges') IS NULL
     OR to_regclass('public.community_servers') IS NULL
     OR to_regclass('public.community_agent_credentials') IS NULL
     OR to_regclass('public.community_server_commands') IS NULL
     OR to_regclass('public.community_server_audit_events') IS NULL
     OR to_regclass('public.community_agent_process_generations') IS NULL
     OR to_regclass('public.community_agent_rate_limit_buckets') IS NULL
     OR to_regclass('public.community_agent_credential_rotation_requests') IS NULL
     OR to_regclass('public.community_agent_enrollment_requests') IS NULL THEN
    RAISE EXCEPTION 'Community Agent schema is incomplete; apply reconciled migrations first';
  END IF;
END
$$;

-- Pairing challenge create/redeem and owner listing/detail require read access.
REVOKE ALL PRIVILEGES ON TABLE public.community_agent_pairing_challenges FROM psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.community_agent_pairing_challenges TO psz_runtime_api;

REVOKE ALL PRIVILEGES ON TABLE public.community_servers FROM psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.community_servers TO psz_runtime_api;

REVOKE ALL PRIVILEGES ON TABLE public.community_agent_credentials FROM psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.community_agent_credentials TO psz_runtime_api;

REVOKE ALL PRIVILEGES ON TABLE public.community_server_commands FROM psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.community_server_commands TO psz_runtime_api;

-- Append-only audit: the API can insert events, but cannot read, mutate or truncate them.
REVOKE ALL PRIVILEGES ON TABLE public.community_server_audit_events FROM psz_runtime_api;
GRANT INSERT ON TABLE public.community_server_audit_events TO psz_runtime_api;

REVOKE ALL PRIVILEGES ON TABLE public.community_agent_process_generations FROM psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.community_agent_process_generations TO psz_runtime_api;

REVOKE ALL PRIVILEGES ON TABLE public.community_agent_rate_limit_buckets FROM psz_runtime_api;
GRANT SELECT, INSERT, UPDATE ON TABLE public.community_agent_rate_limit_buckets TO psz_runtime_api;

-- Enrollment recovery records are append-only and contain only token/code digests.
REVOKE ALL PRIVILEGES ON TABLE public.community_agent_enrollment_requests FROM psz_runtime_api;
GRANT SELECT, INSERT ON TABLE public.community_agent_enrollment_requests TO psz_runtime_api;

-- Rotation idempotency records are append-only from the API's perspective.
REVOKE ALL PRIVILEGES ON TABLE public.community_agent_credential_rotation_requests FROM psz_runtime_api;
GRANT SELECT, INSERT ON TABLE public.community_agent_credential_rotation_requests TO psz_runtime_api;

-- PostgreSQL identity INSERT needs USAGE on the generated sequence.
-- Resolve it from catalog metadata instead of assuming its generated name.
DO $$
DECLARE
  identity_sequence regclass;
BEGIN
  identity_sequence := pg_get_serial_sequence(
    'public.community_server_audit_events',
    'event_id'
  )::regclass;

  IF identity_sequence IS NULL THEN
    RAISE EXCEPTION 'identity sequence for community_server_audit_events.event_id not found';
  END IF;

  EXECUTE format('REVOKE ALL PRIVILEGES ON SEQUENCE %s FROM psz_runtime_api', identity_sequence);
  EXECUTE format('GRANT USAGE ON SEQUENCE %s TO psz_runtime_api', identity_sequence);
END
$$;

COMMIT;
