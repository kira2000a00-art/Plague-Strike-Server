#!/usr/bin/env bash
set -Eeuo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
  printf 'Run this installer rollback test as root.\n' >&2
  exit 1
fi

script_dir="$(cd -- "$(dirname -- "\${BASH_SOURCE[0]}")" && pwd)"
agent_dir="$(cd -- "\${script_dir}/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT
mock_bin="\${tmp}/bin"
state="\${tmp}/state"
mkdir -p "$mock_bin"
: > "$state"

cat > "\${mock_bin}/systemctl" <<'MOCK'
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

cat > "\${mock_bin}/getent" <<'MOCK'
#!/usr/bin/env bash
case "$1:$2" in
  group:psz-agent)
    grep -q '^group-created$' "$TEST_STATE" && printf 'psz-agent:x:998:\n' && exit 0
    exit 2
    ;;
  passwd:psz-agent)
    grep -q '^user-created$' "$TEST_STATE" && printf 'psz-agent:x:998:998:Agent:/nonexistent:/usr/sbin/nologin\n' && exit 0
    exit 2
    ;;
esac
exit 2
MOCK

cat > "\${mock_bin}/groupadd" <<'MOCK'
#!/usr/bin/env bash
printf 'groupadd %s\n' "$*" >> "$TEST_STATE"
printf 'group-created\n' >> "$TEST_STATE"
MOCK
cat > "\${mock_bin}/useradd" <<'MOCK'
#!/usr/bin/env bash
printf 'useradd %s\n' "$*" >> "$TEST_STATE"
printf 'user-created\n' >> "$TEST_STATE"
MOCK
cat > "\${mock_bin}/passwd" <<'MOCK'
#!/usr/bin/env bash
printf 'passwd %s\n' "$*" >> "$TEST_STATE"
exit 42
MOCK
cat > "\${mock_bin}/userdel" <<'MOCK'
#!/usr/bin/env bash
printf 'userdel %s\n' "$*" >> "$TEST_STATE"
sed -i '/^user-created$/d' "$TEST_STATE"
MOCK
cat > "\${mock_bin}/groupdel" <<'MOCK'
#!/usr/bin/env bash
printf 'groupdel %s\n' "$*" >> "$TEST_STATE"
sed -i '/^group-created$/d' "$TEST_STATE"
MOCK
chmod 0755 "\${mock_bin}/"*

config="\${tmp}/config.json"
printf '%s\n' '{}' > "$config"

if PATH="\${mock_bin}:$PATH" TEST_STATE="$state" bash "\${agent_dir}/scripts/install.sh" "$config"; then
  printf 'Installer unexpectedly succeeded after passwd failure.\n' >&2
  exit 1
fi

if grep -qE '^(group-created|user-created)$' "$state"; then
  printf 'Installer rollback left a newly created account or group behind.\n' >&2
  cat "$state" >&2
  exit 1
fi

grep -q '^userdel psz-agent$' "$state"
grep -q '^groupdel psz-agent$' "$state"
printf 'Installer account-creation rollback test passed.\n'
