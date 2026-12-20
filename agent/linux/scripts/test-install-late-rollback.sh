#!/usr/bin/env bash
set -Eeuo pipefail
[[ "$(id -u)" -eq 0 ]] || { echo "Run as root." >&2; exit 1; }
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
agent_dir="$(cd -- "${script_dir}/.." && pwd)"
tmp="$(mktemp -d)"
test_root="$(mktemp -d /tmp/psz-install-test.XXXXXX)"
chmod 0700 "$test_root"
trap 'rm -rf -- "$tmp" "$test_root"' EXIT
mock_bin="${tmp}/bin"
state="${tmp}/state"
mkdir -p "$mock_bin"
: > "$state"

cat > "${mock_bin}/systemctl" <<'MOCK'
#!/usr/bin/env bash
printf 'systemctl %s\n' "$*" >> "$TEST_STATE"
case "$1:$2" in
  cat:psz-dedicated-server.service) exit 0 ;;
  cat:psz-community-agent.service) exit 1 ;;
  daemon-reload:) exit 0 ;;
esac
exit 90
MOCK
cat > "${mock_bin}/systemd-analyze" <<'MOCK'
#!/usr/bin/env bash
printf 'systemd-analyze %s\n' "$*" >> "$TEST_STATE"
[[ "$1" != "verify" ]] && exit 0
exit 42
MOCK
cat > "${mock_bin}/visudo" <<'MOCK'
#!/usr/bin/env bash
printf 'visudo %s\n' "$*" >> "$TEST_STATE"
exit 0
MOCK
cat > "${mock_bin}/runuser" <<'MOCK'
#!/usr/bin/env bash
printf 'runuser %s\n' "$*" >> "$TEST_STATE"
exit 0
MOCK
cat > "${mock_bin}/getent" <<'MOCK'
#!/usr/bin/env bash
case "$1:$2" in
  group:psz-agent) grep -q '^group-created$' "$TEST_STATE" && { echo 'psz-agent:x:998:'; exit 0; }; exit 2 ;;
  passwd:psz-agent) grep -q '^user-created$' "$TEST_STATE" && { echo 'psz-agent:x:998:998:Agent:/nonexistent:/usr/sbin/nologin'; exit 0; }; exit 2 ;;
esac
exit 2
MOCK
cat > "${mock_bin}/groupadd" <<'MOCK'
#!/usr/bin/env bash
echo group-created >> "$TEST_STATE"
MOCK
cat > "${mock_bin}/useradd" <<'MOCK'
#!/usr/bin/env bash
echo user-created >> "$TEST_STATE"
MOCK
cat > "${mock_bin}/passwd" <<'MOCK'
#!/usr/bin/env bash
if [[ "$1" == "--lock" ]]; then echo password-locked >> "$TEST_STATE"; exit 0; fi
if [[ "$1" == "-S" ]]; then echo 'psz-agent L 2026-01-01 0 99999 7 -1'; exit 0; fi
exit 90
MOCK
cat > "${mock_bin}/id" <<'MOCK'
#!/usr/bin/env bash
case "$*" in
  "-gn psz-agent") echo psz-agent ;;
  "-nG psz-agent") echo psz-agent ;;
  *) exec /usr/bin/id "$@" ;;
esac
MOCK
cat > "${mock_bin}/stat" <<'MOCK'
#!/usr/bin/env bash
format="$2"
target="$4"
if [[ "$format" == "%U:%G:%a" && "$target" == */etc/psz-community-agent ]]; then echo root:root:755; exit 0; fi
if [[ "$format" == "%U:%G:%a" && "$target" == */var/lib/psz-community-agent ]]; then echo psz-agent:psz-agent:700; exit 0; fi
exec /usr/bin/stat "$@"
MOCK
cat > "${mock_bin}/install" <<'MOCK'
#!/usr/bin/env bash
if [[ "$1" == "-d" ]]; then mkdir -p "${@: -1}"; exit 0; fi
target="${@: -1}"
source_file="${@: -2:1}"
mkdir -p "$(dirname -- "$target")"
cp -- "$source_file" "$target"
mode=""
while (($#)); do
  if [[ "$1" == "-m" ]]; then mode="$2"; shift 2; else shift; fi
done
[[ -z "$mode" ]] || chmod "$mode" "$target"
MOCK
cat > "${mock_bin}/userdel" <<'MOCK'
#!/usr/bin/env bash
echo "userdel $*" >> "$TEST_STATE"
sed -i '/^user-created$/d' "$TEST_STATE"
MOCK
cat > "${mock_bin}/groupdel" <<'MOCK'
#!/usr/bin/env bash
echo "groupdel $*" >> "$TEST_STATE"
sed -i '/^group-created$/d' "$TEST_STATE"
MOCK
chmod 0755 "${mock_bin}/"*
config="${tmp}/config.json"
echo '{}' > "$config"

set +e
PATH="${mock_bin}:$PATH" TEST_STATE="$state" PSZ_INSTALL_TEST_MODE=1 PSZ_INSTALL_ROOT="$test_root" bash "${agent_dir}/scripts/install.sh" "$config"
installer_status=$?
set -e
if [[ "$installer_status" -eq 0 ]]; then
  echo "Installer unexpectedly succeeded despite systemd-analyze failure." >&2
  exit 1
fi

for target in \
  "${test_root}/usr/local/bin/psz-community-agent" \
  "${test_root}/etc/psz-community-agent/config.json" \
  "${test_root}/etc/sudoers.d/psz-community-agent" \
  "${test_root}/etc/systemd/system/psz-community-agent.service"; do
  [[ ! -e "$target" && ! -L "$target" ]] || { echo "Rollback left file: $target" >&2; exit 1; }
done
for directory in "${test_root}/etc/psz-community-agent" "${test_root}/var/lib/psz-community-agent"; do
  [[ ! -e "$directory" ]] || { echo "Rollback left directory: $directory" >&2; exit 1; }
done
if find "$test_root" -maxdepth 1 -name '.psz-community-agent.service.*' -print -quit | grep -q .; then
  echo "Rollback left unit staging file." >&2
  exit 1
fi
if grep -q '^user-created$' "$state" || grep -q '^group-created$' "$state"; then
  echo "Rollback left account/group behind." >&2
  cat "$state" >&2
  exit 1
fi
grep -q '^userdel psz-agent$' "$state"
grep -q '^groupdel psz-agent$' "$state"
grep -q '^systemd-analyze verify ' "$state"
grep -q '^systemctl daemon-reload$' "$state"
echo "Late installer rollback test passed (systemd-analyze exit 42)."
