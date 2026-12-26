#!/usr/bin/env bash
set -Eeuo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
  printf 'Run this installer rollback test as root.\n' >&2
  exit 1
fi

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
agent_dir="$(cd -- "${script_dir}/.." && pwd)"
tmp="$(mktemp -d)"
test_root="$(mktemp -d /tmp/psz-install-test.XXXXXX)"
chmod 0700 "$test_root"
trap 'rm -rf -- "$tmp" "$test_root"' EXIT
mock_bin="${tmp}/bin"
mkdir -p "$mock_bin"

cat > "${mock_bin}/systemctl" <<'MOCK'
#!/usr/bin/env bash
if [[ "$1" == "cat" && "$2" == "psz-dedicated-server.service" ]]; then
  exit 0
fi
if [[ "$1" == "cat" && "$2" == "psz-community-agent.service" ]]; then
  exit 1
fi
printf 'Unexpected systemctl invocation: %s\n' "$*" >&2
exit 90
MOCK

cat > "${mock_bin}/getent" <<'MOCK'
#!/usr/bin/env bash
case "$1:$2" in
  group:psz-agent)
    if grep -q '^group-preexisting$' "$TEST_STATE" || grep -q '^group-created$' "$TEST_STATE"; then
      printf 'psz-agent:x:998:\n'
      exit 0
    fi
    exit 2
    ;;
  passwd:psz-agent)
    if grep -q '^user-created$' "$TEST_STATE"; then
      printf 'psz-agent:x:998:998:Agent:/nonexistent:/usr/sbin/nologin\n'
      exit 0
    fi
    exit 2
    ;;
esac
exit 2
MOCK

cat > "${mock_bin}/groupadd" <<'MOCK'
#!/usr/bin/env bash
printf 'groupadd %s\n' "$*" >> "$TEST_STATE"
printf 'group-created\n' >> "$TEST_STATE"
MOCK
cat > "${mock_bin}/useradd" <<'MOCK'
#!/usr/bin/env bash
printf 'useradd %s\n' "$*" >> "$TEST_STATE"
printf 'user-created\n' >> "$TEST_STATE"
MOCK
cat > "${mock_bin}/passwd" <<'MOCK'
#!/usr/bin/env bash
printf 'passwd %s\n' "$*" >> "$TEST_STATE"
exit 42
MOCK
cat > "${mock_bin}/userdel" <<'MOCK'
#!/usr/bin/env bash
printf 'userdel %s\n' "$*" >> "$TEST_STATE"
sed -i '/^user-created$/d' "$TEST_STATE"
MOCK
cat > "${mock_bin}/groupdel" <<'MOCK'
#!/usr/bin/env bash
printf 'groupdel %s\n' "$*" >> "$TEST_STATE"
sed -i '/^group-created$/d' "$TEST_STATE"
MOCK
chmod 0755 "${mock_bin}/"*

config="${tmp}/config.json"
printf '%s\n' '{}' > "$config"

run_case() {
  local case_name="$1"
  local preexisting_group="$2"
  local state="${tmp}/${case_name}.state"
  : > "$state"
  if [[ "$preexisting_group" == "yes" ]]; then
    printf 'group-preexisting\n' >> "$state"
  fi

  if PATH="${mock_bin}:$PATH" TEST_STATE="$state" PSZ_INSTALL_TEST_MODE=1 PSZ_INSTALL_TEST_SKIP_SERVER_UNIT_PREFLIGHT=1 PSZ_INSTALL_ROOT="$test_root" bash "${agent_dir}/scripts/install.sh" "$config"; then
    printf 'Installer unexpectedly succeeded in %s.\n' "$case_name" >&2
    exit 1
  fi

  if grep -q '^user-created$' "$state"; then
    printf 'Rollback left its newly created account behind in %s.\n' "$case_name" >&2
    cat "$state" >&2
    exit 1
  fi
  grep -q '^userdel psz-agent$' "$state"

  if [[ "$preexisting_group" == "yes" ]]; then
    if grep -q '^groupdel psz-agent$' "$state"; then
      printf 'Rollback deleted a pre-existing group in %s.\n' "$case_name" >&2
      exit 1
    fi
    grep -q '^group-preexisting$' "$state"
  else
    if grep -q '^group-created$' "$state"; then
      printf 'Rollback left its newly created group behind in %s.\n' "$case_name" >&2
      cat "$state" >&2
      exit 1
    fi
    grep -q '^groupdel psz-agent$' "$state"
  fi
}

run_case "new-group" "no"
run_case "existing-group" "yes"
printf 'Agent account-creation rollback tests passed.\n'
