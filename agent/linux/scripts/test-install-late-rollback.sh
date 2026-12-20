#!/usr/bin/env bash
set -Eeuo pipefail
[[ "$(id -u)" -eq 0 ]] || { echo "Run as root." >&2; exit 1; }
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
agent_dir="$(cd -- "${script_dir}/.." && pwd)"
tmp="$(mktemp -d)"
test_root="$(mktemp -d /tmp/psz-install-test.XXXXXX)"
preserve_root="$(mktemp -d /tmp/psz-install-test.XXXXXX)"
chmod 0700 "$test_root" "$preserve_root"
trap 'rm -rf -- "$tmp" "$test_root" "$preserve_root"' EXIT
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
  daemon-reload:)
    if [[ "${FAIL_DAEMON_RELOAD:-0}" == "1" ]] && [[ "$(grep -c '^systemctl daemon-reload$' "$TEST_STATE")" -ge 2 ]]; then exit 48; fi
    exit 0
    ;;
  enable:--now) [[ "${FAIL_ENABLE:-0}" == "1" ]] && exit 44; exit 0 ;;
  disable:--now) [[ "${FAIL_DISABLE:-0}" == "1" ]] && exit 45; exit 0 ;;
esac
exit 90
MOCK
cat > "${mock_bin}/systemd-analyze" <<'MOCK'
#!/usr/bin/env bash
printf 'systemd-analyze %s\n' "$*" >> "$TEST_STATE"
[[ "$1" != "verify" ]] && exit 0
[[ "${FAIL_SYSTEMD_VERIFY:-1}" == "1" ]] && exit 42
exit 0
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
cat > "${mock_bin}/groupdel" <<'MOCK'
#!/usr/bin/env bash
echo "groupdel $*" >> "$TEST_STATE"
sed -i '/^group-created$/d' "$TEST_STATE"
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
if [[ "${FAIL_USERDEL:-0}" == "1" ]]; then exit 46; fi
sed -i '/^user-created$/d' "$TEST_STATE"
MOCK
cat > "${mock_bin}/groupdel" <<'MOCK'
#!/usr/bin/env bash
echo "groupdel $*" >> "$TEST_STATE"
if [[ "${FAIL_GROUPDEL:-0}" == "1" ]]; then exit 47; fi
sed -i '/^group-created$/d' "$TEST_STATE"
MOCK

chmod 0755 "${mock_bin}/"*
config="${tmp}/config.json"
echo '{}' > "$config"

set +e
PATH="${mock_bin}:$PATH" TEST_STATE="$state" FAIL_SYSTEMD_VERIFY=1 PSZ_INSTALL_TEST_MODE=1 PSZ_INSTALL_ROOT="$test_root" bash "${agent_dir}/scripts/install.sh" "$config"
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


# A failed service disable must prevent destructive cleanup. The installer
# deliberately fails at enable --now after all files and the account exist.
: > "$state"
set +e
PATH="${mock_bin}:$PATH" TEST_STATE="$state" FAIL_SYSTEMD_VERIFY=0 FAIL_ENABLE=1 FAIL_DISABLE=1 PSZ_INSTALL_TEST_MODE=1 PSZ_INSTALL_ROOT="$preserve_root" bash "${agent_dir}/scripts/install.sh" "$config" >"${tmp}/preserve.log" 2>&1
preserve_status=$?
set -e
if [[ "$preserve_status" -eq 0 ]]; then
  echo "Installer unexpectedly succeeded despite enable failure." >&2
  cat "${tmp}/preserve.log" >&2
  exit 1
fi

for target in \
  "${preserve_root}/usr/local/bin/psz-community-agent" \
  "${preserve_root}/etc/psz-community-agent/config.json" \
  "${preserve_root}/etc/sudoers.d/psz-community-agent" \
  "${preserve_root}/etc/systemd/system/psz-community-agent.service"; do
  [[ -f "$target" ]] || { echo "Rollback removed a file needed for manual recovery: $target" >&2; exit 1; }
done
for directory in "${preserve_root}/etc/psz-community-agent" "${preserve_root}/var/lib/psz-community-agent"; do
  [[ -d "$directory" ]] || { echo "Rollback removed a directory needed for manual recovery: $directory" >&2; exit 1; }
done
grep -q '^user-created$' "$state"
grep -q '^group-created$' "$state"
! grep -q '^userdel psz-agent$' "$state"
! grep -q '^groupdel psz-agent$' "$state"
grep -q '^systemctl disable --now psz-community-agent.service$' "$state"
grep -Fq 'WARNING: could not stop/disable psz-community-agent.service; preserving its files, directories and account for manual recovery.' "${tmp}/preserve.log"
echo "Late installer rollback preservation test passed (systemctl disable failure)."


# If removing the installer-created account fails, its group must be retained.
: > "$state"
set +e
PATH="${mock_bin}:$PATH" TEST_STATE="$state" FAIL_SYSTEMD_VERIFY=1 FAIL_USERDEL=1 PSZ_INSTALL_TEST_MODE=1 PSZ_INSTALL_ROOT="$test_root" bash "${agent_dir}/scripts/install.sh" "$config" >"${tmp}/userdel.log" 2>&1
userdel_status=$?
set -e
if [[ "$userdel_status" -eq 0 ]]; then
  echo "Installer unexpectedly succeeded despite systemd validation and userdel failures." >&2
  cat "${tmp}/userdel.log" >&2
  exit 1
fi
grep -q '^user-created$' "$state"
grep -q '^group-created$' "$state"
grep -q '^userdel psz-agent$' "$state"
! grep -q '^groupdel psz-agent$' "$state"
! grep -q '^systemctl disable --now psz-community-agent.service$' "$state"
for target in \
  "${test_root}/usr/local/bin/psz-community-agent" \
  "${test_root}/etc/psz-community-agent/config.json" \
  "${test_root}/etc/sudoers.d/psz-community-agent" \
  "${test_root}/etc/systemd/system/psz-community-agent.service"; do
  [[ ! -e "$target" && ! -L "$target" ]] || { echo "Rollback left installed file after account removal failure: $target" >&2; exit 1; }
done
for directory in "${test_root}/etc/psz-community-agent" "${test_root}/var/lib/psz-community-agent"; do
  [[ ! -e "$directory" ]] || { echo "Rollback left created directory after account removal failure: $directory" >&2; exit 1; }
done
grep -Fq 'WARNING: could not remove installer-created account psz-agent; preserving its group.' "${tmp}/userdel.log"
echo "Late installer rollback account-preservation test passed (userdel failure)."

# If daemon-reload fails during rollback, report that systemd may need a manual reload.
: > "$state"
set +e
PATH="${mock_bin}:$PATH" TEST_STATE="$state" FAIL_SYSTEMD_VERIFY=0 FAIL_ENABLE=1 FAIL_DAEMON_RELOAD=1 PSZ_INSTALL_TEST_MODE=1 PSZ_INSTALL_ROOT="$test_root" bash "${agent_dir}/scripts/install.sh" "$config" >"${tmp}/daemon-reload.log" 2>&1
daemon_reload_status=$?
set -e
if [[ "$daemon_reload_status" -eq 0 ]]; then
  echo "Installer unexpectedly succeeded despite enable and rollback daemon-reload failures." >&2
  cat "${tmp}/daemon-reload.log" >&2
  exit 1
fi
grep -q '^systemctl daemon-reload$' "$state"
[[ "$(grep -c '^systemctl daemon-reload$' "$state")" -eq 2 ]]
grep -q '^systemctl disable --now psz-community-agent.service$' "$state"
for target in \
  "${test_root}/usr/local/bin/psz-community-agent" \
  "${test_root}/etc/psz-community-agent/config.json" \
  "${test_root}/etc/sudoers.d/psz-community-agent" \
  "${test_root}/etc/systemd/system/psz-community-agent.service"; do
  [[ ! -e "$target" && ! -L "$target" ]] || { echo "Rollback left installed file after daemon-reload failure: $target" >&2; exit 1; }
done
! grep -q '^user-created$' "$state"
! grep -q '^group-created$' "$state"
grep -Fq 'WARNING: systemd daemon-reload failed after removing psz-community-agent.service; run systemctl daemon-reload manually and inspect ' "${tmp}/daemon-reload.log"
echo "Late installer rollback daemon-reload warning test passed."

# If user removal succeeds but group removal fails, retain the group and warn.
: > "$state"
set +e
PATH="${mock_bin}:$PATH" TEST_STATE="$state" FAIL_SYSTEMD_VERIFY=1 FAIL_GROUPDEL=1 PSZ_INSTALL_TEST_MODE=1 PSZ_INSTALL_ROOT="$test_root" bash "${agent_dir}/scripts/install.sh" "$config" >"${tmp}/groupdel.log" 2>&1
groupdel_status=$?
set -e
if [[ "$groupdel_status" -eq 0 ]]; then
  echo "Installer unexpectedly succeeded despite systemd validation and groupdel failures." >&2
  cat "${tmp}/groupdel.log" >&2
  exit 1
fi
! grep -q '^user-created$' "$state"
grep -q '^group-created$' "$state"
grep -q '^userdel psz-agent$' "$state"
grep -q '^groupdel psz-agent$' "$state"
! grep -q '^systemctl disable --now psz-community-agent.service$' "$state"
grep -Fq 'WARNING: could not remove installer-created group psz-agent; it was left for manual cleanup.' "${tmp}/groupdel.log"
for target in \
  "${test_root}/usr/local/bin/psz-community-agent" \
  "${test_root}/etc/psz-community-agent/config.json" \
  "${test_root}/etc/sudoers.d/psz-community-agent" \
  "${test_root}/etc/systemd/system/psz-community-agent.service"; do
  [[ ! -e "$target" && ! -L "$target" ]] || { echo "Rollback left installed file after group removal failure: $target" >&2; exit 1; }
done
for directory in "${test_root}/etc/psz-community-agent" "${test_root}/var/lib/psz-community-agent"; do
  [[ ! -e "$directory" ]] || { echo "Rollback left created directory after group removal failure: $directory" >&2; exit 1; }
done
echo "Late installer rollback group-preservation test passed (groupdel failure)."
 "$TEST_STATE")" -ge 2 ]]; then exit 48; fi
    exit 0
    ;;
  enable:--now) [[ "${FAIL_ENABLE:-0}" == "1" ]] && exit 44; exit 0 ;;
  disable:--now) [[ "${FAIL_DISABLE:-0}" == "1" ]] && exit 45; exit 0 ;;
esac
exit 90
MOCK
cat > "${mock_bin}/systemd-analyze" <<'MOCK'
#!/usr/bin/env bash
printf 'systemd-analyze %s\n' "$*" >> "$TEST_STATE"
[[ "$1" != "verify" ]] && exit 0
[[ "${FAIL_SYSTEMD_VERIFY:-1}" == "1" ]] && exit 42
exit 0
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
cat > "${mock_bin}/groupdel" <<'MOCK'
#!/usr/bin/env bash
echo "groupdel $*" >> "$TEST_STATE"
sed -i '/^group-created$/d' "$TEST_STATE"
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
if [[ "${FAIL_USERDEL:-0}" == "1" ]]; then exit 46; fi
sed -i '/^user-created$/d' "$TEST_STATE"
MOCK
cat > "${mock_bin}/groupdel" <<'MOCK'
#!/usr/bin/env bash
echo "groupdel $*" >> "$TEST_STATE"
if [[ "${FAIL_GROUPDEL:-0}" == "1" ]]; then exit 47; fi
sed -i '/^group-created$/d' "$TEST_STATE"
MOCK

chmod 0755 "${mock_bin}/"*
config="${tmp}/config.json"
echo '{}' > "$config"

set +e
PATH="${mock_bin}:$PATH" TEST_STATE="$state" FAIL_SYSTEMD_VERIFY=1 PSZ_INSTALL_TEST_MODE=1 PSZ_INSTALL_ROOT="$test_root" bash "${agent_dir}/scripts/install.sh" "$config"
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


# A failed service disable must prevent destructive cleanup. The installer
# deliberately fails at enable --now after all files and the account exist.
: > "$state"
set +e
PATH="${mock_bin}:$PATH" TEST_STATE="$state" FAIL_SYSTEMD_VERIFY=0 FAIL_ENABLE=1 FAIL_DISABLE=1 PSZ_INSTALL_TEST_MODE=1 PSZ_INSTALL_ROOT="$preserve_root" bash "${agent_dir}/scripts/install.sh" "$config" >"${tmp}/preserve.log" 2>&1
preserve_status=$?
set -e
if [[ "$preserve_status" -eq 0 ]]; then
  echo "Installer unexpectedly succeeded despite enable failure." >&2
  cat "${tmp}/preserve.log" >&2
  exit 1
fi

for target in \
  "${preserve_root}/usr/local/bin/psz-community-agent" \
  "${preserve_root}/etc/psz-community-agent/config.json" \
  "${preserve_root}/etc/sudoers.d/psz-community-agent" \
  "${preserve_root}/etc/systemd/system/psz-community-agent.service"; do
  [[ -f "$target" ]] || { echo "Rollback removed a file needed for manual recovery: $target" >&2; exit 1; }
done
for directory in "${preserve_root}/etc/psz-community-agent" "${preserve_root}/var/lib/psz-community-agent"; do
  [[ -d "$directory" ]] || { echo "Rollback removed a directory needed for manual recovery: $directory" >&2; exit 1; }
done
grep -q '^user-created$' "$state"
grep -q '^group-created$' "$state"
! grep -q '^userdel psz-agent$' "$state"
! grep -q '^groupdel psz-agent$' "$state"
grep -q '^systemctl disable --now psz-community-agent.service$' "$state"
grep -Fq 'WARNING: could not stop/disable psz-community-agent.service; preserving its files, directories and account for manual recovery.' "${tmp}/preserve.log"
echo "Late installer rollback preservation test passed (systemctl disable failure)."


# If removing the installer-created account fails, its group must be retained.
: > "$state"
set +e
PATH="${mock_bin}:$PATH" TEST_STATE="$state" FAIL_SYSTEMD_VERIFY=1 FAIL_USERDEL=1 PSZ_INSTALL_TEST_MODE=1 PSZ_INSTALL_ROOT="$test_root" bash "${agent_dir}/scripts/install.sh" "$config" >"${tmp}/userdel.log" 2>&1
userdel_status=$?
set -e
if [[ "$userdel_status" -eq 0 ]]; then
  echo "Installer unexpectedly succeeded despite systemd validation and userdel failures." >&2
  cat "${tmp}/userdel.log" >&2
  exit 1
fi
grep -q '^user-created$' "$state"
grep -q '^group-created$' "$state"
grep -q '^userdel psz-agent$' "$state"
! grep -q '^groupdel psz-agent$' "$state"
! grep -q '^systemctl disable --now psz-community-agent.service$' "$state"
for target in \
  "${test_root}/usr/local/bin/psz-community-agent" \
  "${test_root}/etc/psz-community-agent/config.json" \
  "${test_root}/etc/sudoers.d/psz-community-agent" \
  "${test_root}/etc/systemd/system/psz-community-agent.service"; do
  [[ ! -e "$target" && ! -L "$target" ]] || { echo "Rollback left installed file after account removal failure: $target" >&2; exit 1; }
done
for directory in "${test_root}/etc/psz-community-agent" "${test_root}/var/lib/psz-community-agent"; do
  [[ ! -e "$directory" ]] || { echo "Rollback left created directory after account removal failure: $directory" >&2; exit 1; }
done
grep -Fq 'WARNING: could not remove installer-created account psz-agent; preserving its group.' "${tmp}/userdel.log"
echo "Late installer rollback account-preservation test passed (userdel failure)."

# If user removal succeeds but group removal fails, retain the group and warn.
: > "$state"
set +e
PATH="${mock_bin}:$PATH" TEST_STATE="$state" FAIL_SYSTEMD_VERIFY=1 FAIL_GROUPDEL=1 PSZ_INSTALL_TEST_MODE=1 PSZ_INSTALL_ROOT="$test_root" bash "${agent_dir}/scripts/install.sh" "$config" >"${tmp}/groupdel.log" 2>&1
groupdel_status=$?
set -e
if [[ "$groupdel_status" -eq 0 ]]; then
  echo "Installer unexpectedly succeeded despite systemd validation and groupdel failures." >&2
  cat "${tmp}/groupdel.log" >&2
  exit 1
fi
! grep -q '^user-created$' "$state"
grep -q '^group-created$' "$state"
grep -q '^userdel psz-agent$' "$state"
grep -q '^groupdel psz-agent$' "$state"
! grep -q '^systemctl disable --now psz-community-agent.service$' "$state"
grep -Fq 'WARNING: could not remove installer-created group psz-agent; it was left for manual cleanup.' "${tmp}/groupdel.log"
for target in \
  "${test_root}/usr/local/bin/psz-community-agent" \
  "${test_root}/etc/psz-community-agent/config.json" \
  "${test_root}/etc/sudoers.d/psz-community-agent" \
  "${test_root}/etc/systemd/system/psz-community-agent.service"; do
  [[ ! -e "$target" && ! -L "$target" ]] || { echo "Rollback left installed file after group removal failure: $target" >&2; exit 1; }
done
for directory in "${test_root}/etc/psz-community-agent" "${test_root}/var/lib/psz-community-agent"; do
  [[ ! -e "$directory" ]] || { echo "Rollback left created directory after group removal failure: $directory" >&2; exit 1; }
done
echo "Late installer rollback group-preservation test passed (groupdel failure)."
