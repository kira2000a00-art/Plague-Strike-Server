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

  -- The runtime role must not gain authority through superuser-like attributes
  -- or by inheriting another role's privileges.
  IF EXISTS (
    SELECT 1
    FROM pg_roles
    WHERE rolname = 'psz_runtime_api'
      AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
  ) THEN
    RAISE EXCEPTION 'psz_runtime_api has an elevated PostgreSQL role attribute';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_auth_members AS membership
    JOIN pg_roles AS runtime_role ON runtime_role.oid = membership.member
    WHERE runtime_role.rolname = 'psz_runtime_api'
  ) THEN
    RAISE EXCEPTION 'psz_runtime_api inherits another PostgreSQL role; remove its role memberships';
  END IF;

  IF has_schema_privilege('psz_runtime_api', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'psz_runtime_api unexpectedly has CREATE on schema public';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.community_server_audit_events'::regclass
      AND tgname = 'community_server_audit_events_append_only'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Community Server audit append-only trigger is missing';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.community_agent_enrollment_requests'::regclass
      AND tgname = 'community_agent_enrollment_requests_append_only'
      AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'Community Agent enrollment append-only trigger is missing';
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
      ('community_agent_credential_rotation_requests', 'TRUNCATE', false),
      ('community_agent_enrollment_requests', 'SELECT', true),
      ('community_agent_enrollment_requests', 'INSERT', true),
      ('community_agent_enrollment_requests', 'UPDATE', false),
      ('community_agent_enrollment_requests', 'DELETE', false),
      ('community_agent_enrollment_requests', 'TRUNCATE', false)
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

  -- Column ACLs are independent from table ACLs. Check every column in
  -- append-only tables so a column-level UPDATE/SELECT grant cannot bypass
  -- the table-level assertions above.
  FOR item IN
    SELECT relation.relname AS table_name, attribute.attname AS column_name
    FROM pg_class AS relation
    JOIN pg_namespace AS namespace ON namespace.oid = relation.relnamespace
    JOIN pg_attribute AS attribute ON attribute.attrelid = relation.oid
    WHERE namespace.nspname = 'public'
      AND relation.relname IN (
        'community_server_audit_events',
        'community_agent_credential_rotation_requests',
        'community_agent_enrollment_requests'
      )
      AND relation.relkind IN ('r', 'p')
      AND attribute.attnum > 0
      AND NOT attribute.attisdropped
  LOOP
    IF has_column_privilege(
      'psz_runtime_api',
      format('public.%I', item.table_name),
      item.column_name,
      'UPDATE'
    ) OR has_column_privilege(
      'psz_runtime_api',
      format('public.%I', item.table_name),
      item.column_name,
      'REFERENCES'
    ) THEN
      RAISE EXCEPTION 'psz_runtime_api has a forbidden column privilege on %.%',
        item.table_name, item.column_name;
    END IF;

    IF item.table_name = 'community_server_audit_events'
       AND has_column_privilege(
         'psz_runtime_api',
         format('public.%I', item.table_name),
         item.column_name,
         'SELECT'
       ) THEN
      RAISE EXCEPTION 'psz_runtime_api unexpectedly has column SELECT on audit events';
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
      ('community_agent_credential_rotation_requests'),
      ('community_agent_enrollment_requests')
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


-- Exercise the actual API DML surface as the restricted role. The transaction is
-- rolled back, so this creates no persistent probe data.
BEGIN;
SET LOCAL ROLE psz_runtime_api;
DO $$
DECLARE
  v_server_id uuid := gen_random_uuid();
  v_credential_id uuid := gen_random_uuid();
  v_command_id uuid := gen_random_uuid();
  v_generation_id uuid := gen_random_uuid();
  v_challenge_id uuid := gen_random_uuid();
  v_rotation_key text := 'privilege-probe-' || gen_random_uuid()::text;
BEGIN
  INSERT INTO community_servers (community_server_id, owner_account_id, display_name)
  VALUES (v_server_id, 'runtime-privilege-probe', 'Runtime privilege probe');

  INSERT INTO community_agent_pairing_challenges
    (challenge_id, code_digest, account_id, server_label, expires_at)
  VALUES
    (v_challenge_id, decode(repeat('b', 64), 'hex'), 'runtime-privilege-probe',
     'Runtime privilege probe', clock_timestamp() + interval '10 minutes');

  INSERT INTO community_agent_credentials
    (credential_id, community_server_id, token_digest)
  VALUES (v_credential_id, v_server_id, decode(repeat('a', 64), 'hex'));

  INSERT INTO community_agent_process_generations
    (community_server_id, process_generation, last_sequence)
  VALUES (v_server_id, v_generation_id, 0);

  INSERT INTO community_server_commands
    (command_id, community_server_id, actor_account_id, idempotency_key, operation, expires_at)
  VALUES
    (v_command_id, v_server_id, 'runtime-privilege-probe', 'privilege-probe',
     'server.start', clock_timestamp() + interval '1 minute');

  INSERT INTO community_server_audit_events
    (community_server_id, actor_account_id, event_type)
  VALUES (v_server_id, 'runtime-privilege-probe', 'ci.probe');

  INSERT INTO community_agent_rate_limit_buckets
    (scope_type, scope_hash, action, window_started_at, request_count)
  VALUES ('account', repeat('c', 64), 'heartbeat', clock_timestamp(), 1)
  ON CONFLICT (scope_type, scope_hash, action, window_started_at)
  DO UPDATE SET request_count = community_agent_rate_limit_buckets.request_count + 1;

  INSERT INTO community_agent_credential_rotation_requests
    (community_server_id, idempotency_key, credential_id, token_digest, actor_account_id)
  VALUES
    (v_server_id, v_rotation_key, v_credential_id, decode(repeat('a', 64), 'hex'),
     'runtime-privilege-probe');

  INSERT INTO community_agent_enrollment_requests
    (idempotency_key, challenge_id, code_digest, token_digest, community_server_id, credential_id)
  VALUES
    (gen_random_uuid(), v_challenge_id, decode(repeat('b', 64), 'hex'),
     decode(repeat('a', 64), 'hex'), v_server_id, v_credential_id);

  UPDATE community_agent_pairing_challenges
    SET consumed_at = clock_timestamp()
    WHERE challenge_id = v_challenge_id;
  UPDATE community_servers SET last_seen_at = clock_timestamp()
    WHERE community_server_id = v_server_id;
  UPDATE community_agent_credentials SET last_used_at = clock_timestamp()
    WHERE credential_id = v_credential_id;
  UPDATE community_agent_process_generations
    SET last_seen_at = clock_timestamp(), last_sequence = 1
    WHERE community_server_id = v_server_id AND process_generation = v_generation_id;
  UPDATE community_server_commands
    SET status = 'delivered', delivered_at = clock_timestamp(), last_transition_at = clock_timestamp()
    WHERE command_id = v_command_id;

  BEGIN
    UPDATE community_server_audit_events SET actor_account_id = 'mutated'
      WHERE community_server_id = v_server_id;
    RAISE EXCEPTION 'API role unexpectedly updated append-only audit events';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    DELETE FROM community_agent_credential_rotation_requests
      WHERE community_server_id = v_server_id;
    RAISE EXCEPTION 'API role unexpectedly deleted rotation idempotency records';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    EXECUTE 'TRUNCATE TABLE community_server_audit_events';
    RAISE EXCEPTION 'API role unexpectedly truncated append-only audit events';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    UPDATE community_agent_enrollment_requests SET token_digest = decode(repeat('d', 64), 'hex')
      WHERE community_server_id = v_server_id;
    RAISE EXCEPTION 'API role unexpectedly updated enrollment recovery records';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;

  BEGIN
    DELETE FROM community_agent_enrollment_requests
      WHERE community_server_id = v_server_id;
    RAISE EXCEPTION 'API role unexpectedly deleted enrollment recovery records';
  EXCEPTION WHEN insufficient_privilege THEN
    NULL;
  END;
END
$$;
ROLLBACK;
