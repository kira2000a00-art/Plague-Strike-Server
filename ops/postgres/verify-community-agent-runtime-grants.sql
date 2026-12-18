-- Run as a database administrator after community-agent-runtime-grants.sql.
-- Checks effective privileges, including inherited grants, for psz_runtime_api.
DO $$
DECLARE
  item record;
  privilege_name text;
  expected boolean;
  actual boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'psz_runtime_api') THEN
    RAISE EXCEPTION 'psz_runtime_api role does not exist';
  END IF;

  FOR item IN
    SELECT * FROM (VALUES
      ('community_agent_pairing_challenges', 'SELECT', true),
      ('community_agent_pairing_challenges', 'INSERT', true),
      ('community_agent_pairing_challenges', 'UPDATE', true),
      ('community_agent_pairing_challenges', 'DELETE', false),
      ('community_agent_pairing_challenges', 'TRUNCATE', false),
      ('community_servers', 'SELECT', true),
      ('community_servers', 'INSERT', true),
      ('community_servers', 'UPDATE', true),
      ('community_servers', 'DELETE', false),
      ('community_servers', 'TRUNCATE', false),
      ('community_agent_credentials', 'SELECT', true),
      ('community_agent_credentials', 'INSERT', true),
      ('community_agent_credentials', 'UPDATE', true),
      ('community_agent_credentials', 'DELETE', false),
      ('community_agent_credentials', 'TRUNCATE', false),
      ('community_server_commands', 'SELECT', true),
      ('community_server_commands', 'INSERT', true),
      ('community_server_commands', 'UPDATE', true),
      ('community_server_commands', 'DELETE', false),
      ('community_server_commands', 'TRUNCATE', false),
      ('community_server_audit_events', 'SELECT', false),
      ('community_server_audit_events', 'INSERT', true),
      ('community_server_audit_events', 'UPDATE', false),
      ('community_server_audit_events', 'DELETE', false),
      ('community_server_audit_events', 'TRUNCATE', false),
      ('community_server_audit_events', 'TRIGGER', false),
      ('community_agent_process_generations', 'SELECT', true),
      ('community_agent_process_generations', 'INSERT', true),
      ('community_agent_process_generations', 'UPDATE', true),
      ('community_agent_process_generations', 'DELETE', false),
      ('community_agent_process_generations', 'TRUNCATE', false),
      ('community_agent_rate_limit_buckets', 'SELECT', true),
      ('community_agent_rate_limit_buckets', 'INSERT', true),
      ('community_agent_rate_limit_buckets', 'UPDATE', true),
      ('community_agent_rate_limit_buckets', 'DELETE', false),
      ('community_agent_rate_limit_buckets', 'TRUNCATE', false),
      ('community_agent_credential_rotation_requests', 'SELECT', true),
      ('community_agent_credential_rotation_requests', 'INSERT', true),
      ('community_agent_credential_rotation_requests', 'UPDATE', false),
      ('community_agent_credential_rotation_requests', 'DELETE', false),
      ('community_agent_credential_rotation_requests', 'TRUNCATE', false)
    ) AS expected_grants(table_name, privilege_name, expected)
  LOOP
    actual := has_table_privilege(
      'psz_runtime_api',
      format('public.%I', item.table_name),
      item.privilege_name
    );
    IF actual IS DISTINCT FROM item.expected THEN
      RAISE EXCEPTION 'unexpected effective privilege: psz_runtime_api %.% expected %, got %',
        item.table_name, item.privilege_name, item.expected, actual;
    END IF;
  END LOOP;

  -- Reject dangerous privileges even if inherited through another role.
  FOR item IN
    SELECT table_name FROM (VALUES
      ('community_agent_pairing_challenges'),
      ('community_servers'),
      ('community_agent_credentials'),
      ('community_server_commands'),
      ('community_server_audit_events'),
      ('community_agent_process_generations'),
      ('community_agent_rate_limit_buckets'),
      ('community_agent_credential_rotation_requests')
    ) AS community_tables(table_name)
  LOOP
    FOREACH privilege_name IN ARRAY ARRAY['DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']
    LOOP
      IF has_table_privilege(
        'psz_runtime_api',
        format('public.%I', item.table_name),
        privilege_name
      ) THEN
        RAISE EXCEPTION 'psz_runtime_api unexpectedly has %.% privilege',
          item.table_name, privilege_name;
      END IF;
    END LOOP;
  END LOOP;

  IF NOT has_sequence_privilege(
    'psz_runtime_api',
    pg_get_serial_sequence('public.community_server_audit_events', 'event_id'),
    'USAGE'
  ) THEN
    RAISE EXCEPTION 'psz_runtime_api lacks USAGE on audit identity sequence';
  END IF;

  IF has_sequence_privilege(
    'psz_runtime_api',
    pg_get_serial_sequence('public.community_server_audit_events', 'event_id'),
    'UPDATE'
  ) OR has_sequence_privilege(
    'psz_runtime_api',
    pg_get_serial_sequence('public.community_server_audit_events', 'event_id'),
    'SELECT'
  ) THEN
    RAISE EXCEPTION 'psz_runtime_api unexpectedly has SELECT or UPDATE on audit identity sequence';
  END IF;
END
$$;
