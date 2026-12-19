-- Least-privilege grants for the dedicated Server Process Bootstrap Worker.
-- Run as the database owner after migrations 014, 022, 025, 026 and 027.
-- The login role must be provisioned separately; this file never creates or
-- assigns a password to a login role.
--
-- Expected runtime login/group role: psz_server_bootstrap
-- This worker must NOT reuse psz_api_runtime, psz_migrator or a table owner.
--
-- The application uses unqualified table names and therefore expects public
-- in its search_path. Adjust the schema consistently if the deployment differs.

DO $bootstrap_role_check$
DECLARE
  bootstrap_role_oid OID;
  role_is_privileged BOOLEAN;
  role_inherits_other_roles BOOLEAN;
  bootstrap_role_inherits BOOLEAN;
  bootstrap_role_can_login BOOLEAN;
  bootstrap_member_count INTEGER;
BEGIN
  SELECT oid,
         rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls,
         rolinherit,
         rolcanlogin
    INTO bootstrap_role_oid, role_is_privileged, bootstrap_role_inherits, bootstrap_role_can_login
    FROM pg_roles
   WHERE rolname = 'psz_server_bootstrap';

  IF bootstrap_role_oid IS NULL THEN
    RAISE EXCEPTION 'Required role psz_server_bootstrap does not exist; provision its login/secret first';
  END IF;
  IF role_is_privileged OR NOT bootstrap_role_inherits OR bootstrap_role_can_login THEN
    RAISE EXCEPTION 'psz_server_bootstrap must be a non-privileged NOLOGIN INHERIT group role';
  END IF;

  SELECT count(*) INTO bootstrap_member_count
    FROM pg_auth_members WHERE roleid = bootstrap_role_oid;
  IF bootstrap_member_count = 0 THEN
    RAISE EXCEPTION 'psz_server_bootstrap requires a dedicated LOGIN member';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM pg_auth_members membership
      JOIN pg_roles login_role ON login_role.oid = membership.member
     WHERE membership.roleid = bootstrap_role_oid
       AND (NOT login_role.rolcanlogin OR NOT login_role.rolinherit
         OR login_role.rolsuper OR login_role.rolcreatedb OR login_role.rolcreaterole
         OR login_role.rolreplication OR login_role.rolbypassrls)
  ) THEN
    RAISE EXCEPTION 'Every psz_server_bootstrap member must be a restricted INHERIT LOGIN role';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM pg_auth_members membership
      JOIN pg_auth_members other_membership ON other_membership.member = membership.member
     WHERE membership.roleid = bootstrap_role_oid
       AND other_membership.roleid <> bootstrap_role_oid
  ) THEN
    RAISE EXCEPTION 'A psz_server_bootstrap login member inherits another PostgreSQL role';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_auth_members WHERE member = bootstrap_role_oid
  ) INTO role_inherits_other_roles;
  IF role_inherits_other_roles THEN
    RAISE EXCEPTION 'psz_server_bootstrap is a member of another role; remove inherited memberships before granting';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_database
     WHERE datname = current_database() AND datdba = bootstrap_role_oid
  ) THEN
    RAISE EXCEPTION 'psz_server_bootstrap must not own the target database';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_namespace
     WHERE nspname = 'public' AND nspowner = bootstrap_role_oid
  ) THEN
    RAISE EXCEPTION 'psz_server_bootstrap must not own schema public';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_class
     WHERE relnamespace = 'public'::regnamespace
       AND relowner = bootstrap_role_oid
       AND relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
  ) THEN
    RAISE EXCEPTION 'psz_server_bootstrap must not own relations in schema public';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM pg_auth_members membership
     WHERE membership.roleid = bootstrap_role_oid
       AND (
         EXISTS (SELECT 1 FROM pg_database WHERE datname = current_database() AND datdba = membership.member)
         OR EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'public' AND nspowner = membership.member)
         OR EXISTS (
           SELECT 1 FROM pg_class
            WHERE relnamespace = 'public'::regnamespace
              AND relowner = membership.member
              AND relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
         )
         OR EXISTS (
           SELECT 1 FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace
              AND p.proowner = membership.member
         )
       )
  ) THEN
    RAISE EXCEPTION 'A psz_server_bootstrap login member must not own the database, public schema, relations or functions';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proowner = bootstrap_role_oid
  ) THEN
    RAISE EXCEPTION 'psz_server_bootstrap must not own functions in schema public';
  END IF;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO psz_server_bootstrap', current_database());
END
$bootstrap_role_check$;

GRANT USAGE ON SCHEMA public TO psz_server_bootstrap;
REVOKE CREATE ON SCHEMA public FROM psz_server_bootstrap;

-- Read only the provisioning fields used to identify a completed operation.
GRANT SELECT (
  operation_id,
  registration_request_id,
  server_instance_id,
  provider_server_id,
  status,
  completed_at
) ON TABLE public.provider_provisioning_operations TO psz_server_bootstrap;

-- Read only registration identity/state and encrypted bootstrap payload.
-- Plaintext credentials are decrypted in worker memory and are never stored
-- in the bootstrap operation table.
GRANT SELECT (
  registration_request_id,
  provider_server_id,
  server_instance_id,
  status,
  heartbeat_token_ciphertext,
  admission_credential_ciphertext
) ON TABLE public.server_registration_outbox TO psz_server_bootstrap;

-- Read only the server identity, generation, readiness and credential digest
-- needed to fence stale bootstrap operations.
GRANT SELECT (
  server_instance_id,
  provider_server_id,
  process_generation,
  status,
  last_heartbeat_at,
  admission_credential_hash
) ON TABLE public.server_instances TO psz_server_bootstrap;

-- The bootstrap queue is the only table this worker may insert/update.
GRANT SELECT ON TABLE public.server_process_bootstrap_operations TO psz_server_bootstrap;

GRANT INSERT (
  operation_id,
  provisioning_operation_id,
  registration_request_id,
  server_instance_id,
  provider_server_id,
  process_generation
) ON TABLE public.server_process_bootstrap_operations TO psz_server_bootstrap;

GRANT UPDATE (
  status,
  secret_delivery_receipt,
  start_receipt,
  attempts,
  failure_attempts,
  available_at,
  worker_id,
  locked_by,
  locked_until,
  last_error_code,
  updated_at,
  ready_at
) ON TABLE public.server_process_bootstrap_operations TO psz_server_bootstrap;

-- No DELETE, TRUNCATE, REFERENCES, TRIGGER, schema CREATE, or ownership rights
-- are granted by this script. PostgreSQL privileges are additive, so login members
-- must receive object access only through this group role. Reject direct ACL entries
-- on public relations (including column-level ACLs) that could widen that access.

DO $bootstrap_schema_check$
BEGIN
  IF has_schema_privilege('psz_server_bootstrap', 'public', 'CREATE')
     OR EXISTS (
       SELECT 1
         FROM pg_auth_members membership
        WHERE membership.roleid = 'psz_server_bootstrap'::regrole
          AND has_schema_privilege(membership.member, 'public', 'CREATE')
     ) THEN
    RAISE EXCEPTION 'A psz_server_bootstrap role or login member still has CREATE privilege on schema public';
  END IF;
END
$bootstrap_schema_check$;

DO $bootstrap_member_acl_check$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM pg_auth_members membership
      JOIN pg_class relation
        ON relation.relnamespace = 'public'::regnamespace
       AND relation.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
      CROSS JOIN LATERAL aclexplode(
        COALESCE(relation.relacl, acldefault(
          (CASE WHEN relation.relkind = 'S' THEN 'S' ELSE 'r' END)::"char",
          relation.relowner
        ))
      ) privilege
     WHERE membership.roleid = 'psz_server_bootstrap'::regrole
       AND (privilege.grantee = membership.member OR privilege.grantee = 0)
  ) THEN
    RAISE EXCEPTION 'A psz_server_bootstrap login member has direct or PUBLIC relation privileges; grant access only through psz_server_bootstrap';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM pg_auth_members membership
      JOIN pg_class relation
        ON relation.relnamespace = 'public'::regnamespace
      JOIN pg_attribute attribute
        ON attribute.attrelid = relation.oid
       AND attribute.attnum > 0
       AND NOT attribute.attisdropped
      CROSS JOIN LATERAL aclexplode(attribute.attacl) privilege
     WHERE membership.roleid = 'psz_server_bootstrap'::regrole
       AND privilege.grantee = membership.member
  ) THEN
    RAISE EXCEPTION 'A psz_server_bootstrap login member has direct or PUBLIC column privileges; grant access only through psz_server_bootstrap';
  END IF;
END
$bootstrap_member_acl_check$;
