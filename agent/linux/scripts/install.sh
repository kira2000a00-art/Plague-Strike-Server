#!/usr/bin/env bash
set -Eeuo pipefail

# The installer normally targets the host filesystem. A separate, deliberately
# narrow test mode can redirect installation paths into a disposable /tmp root.
INSTALL_ROOT=""
if [[ "${PSZ_INSTALL_TEST_MODE:-0}" == "1" ]]; then
  requested_root="${PSZ_INSTALL_ROOT:-}"
  if [[ ! "$requested_root" =~ ^/tmp/psz-install-test\.[A-Za-z0-9._-]+$ ]]; then
    printf 'ERROR: test mode requires a direct child of /tmp named psz-install-test.<safe-id>\n' >&2
    exit 1
  fi
  if [[ ! -d "$requested_root" || -L "$requested_root" || ! -O "$requested_root" ]]; then
    printf 'ERROR: test installation root must be an existing directory owned by the installer user, not a symlink\n' >&2
    exit 1
  fi
  root_mode="$(stat -c '%a' -- "$requested_root")" || exit 1
  if [[ "$root_mode" != "700" ]]; then
    printf 'ERROR: test installation root must have mode 0700\n' >&2
    exit 1
  fi
  canonical_root="$(realpath -e -- "$requested_root")" || {
    printf 'ERROR: cannot resolve test installation root\n' >&2
    exit 1
  }
  if [[ "$canonical_root" != "$requested_root" || "$canonical_root" == "/" ]]; then
    printf 'ERROR: test installation root must be a canonical temporary directory\n' >&2
    exit 1
  fi
  INSTALL_ROOT="$canonical_root"
elif [[ -n "${PSZ_INSTALL_ROOT:-}" ]]; then
  printf 'ERROR: PSZ_INSTALL_ROOT is accepted only with PSZ_INSTALL_TEST_MODE=1\n' >&2
  exit 1
fi

readonly AGENT_USER="psz-agent"
readonly AGENT_GROUP="psz-agent"
readonly AGENT_UNIT="psz-community-agent.service"
readonly SERVER_UNIT="psz-dedicated-server.service"
readonly CONFIG_DIR="${INSTALL_ROOT}/etc/psz-community-agent"
readonly CONFIG_FILE="${CONFIG_DIR}/config.json"
readonly STATE_DIR="${INSTALL_ROOT}/var/lib/psz-community-agent"
readonly BINARY="${INSTALL_ROOT}/usr/local/bin/psz-community-agent"
readonly UNIT_FILE="${INSTALL_ROOT}/etc/systemd/system/${AGENT_UNIT}"
readonly SUDOERS_FILE="${INSTALL_ROOT}/etc/sudoers.d/psz-community-agent"

GROUP_CREATED=0
USER_CREATED=0
CONFIG_DIR_CREATED=0
STATE_DIR_CREATED=0
BINARY_INSTALL_ATTEMPTED=0
CONFIG_INSTALL_ATTEMPTED=0
SUDOERS_INSTALL_ATTEMPTED=0
UNIT_INSTALL_ATTEMPTED=0
UNIT_STAGING_FILE=""
SERVICE_ENABLE_ATTEMPTED=0
ROLLBACK_ACTIVE=0

cleanup_on_error() {
  local cleanup_status=0
  trap - ERR
  ROLLBACK_ACTIVE=0
  set +e

  local safe_to_remove=1
  if [[ "$SERVICE_ENABLE_ATTEMPTED" -eq 1 ]]; then
    if ! systemctl disable --now "$AGENT_UNIT" >/dev/null 2>&1; then
      safe_to_remove=0
      cleanup_status=1
      printf 'WARNING: could not stop/disable %s; preserving its files, directories and account for manual recovery.\n' "$AGENT_UNIT" >&2
    fi
  fi

  if [[ "$safe_to_remove" -eq 1 ]]; then
    [[ -z "$UNIT_STAGING_FILE" ]] || rm -f -- "$UNIT_STAGING_FILE"
    [[ "$UNIT_INSTALL_ATTEMPTED" -eq 0 ]] || rm -f -- "$UNIT_FILE"
    [[ "$SUDOERS_INSTALL_ATTEMPTED" -eq 0 ]] || rm -f -- "$SUDOERS_FILE"
    [[ "$BINARY_INSTALL_ATTEMPTED" -eq 0 ]] || rm -f -- "$BINARY"
    [[ "$CONFIG_INSTALL_ATTEMPTED" -eq 0 ]] || rm -f -- "$CONFIG_FILE"

    if [[ "$UNIT_INSTALL_ATTEMPTED" -eq 1 ]]; then
      if ! systemctl daemon-reload >/dev/null 2>&1; then
        cleanup_status=1
        printf 'WARNING: systemd daemon-reload failed after removing %s; the systemd manager state may be stale. Run systemctl daemon-reload manually and verify the service state.\n' "$AGENT_UNIT" >&2
      fi
    fi

    # Remove only directories this invocation was responsible for creating.
    # rmdir deliberately preserves any directory that gained data.
    if [[ "$STATE_DIR_CREATED" -eq 1 ]]; then
      rmdir -- "$STATE_DIR" 2>/dev/null || true
    fi
    if [[ "$CONFIG_DIR_CREATED" -eq 1 ]]; then
      rmdir -- "$CONFIG_DIR" 2>/dev/null || true
    fi

    # Never remove a pre-existing account. If userdel fails, retain its group.
    if [[ "$USER_CREATED" -eq 1 ]]; then
      if userdel "$AGENT_USER"; then
        USER_CREATED=0
      else
        cleanup_status=1
        printf 'WARNING: could not remove installer-created account %s; preserving its group.\n' "$AGENT_USER" >&2
      fi
    fi
    if [[ "$GROUP_CREATED" -eq 1 && "$USER_CREATED" -eq 0 ]]; then
      if ! groupdel "$AGENT_GROUP"; then
        cleanup_status=1
        printf 'WARNING: could not remove installer-created group %s; it was left for manual cleanup.\n' "$AGENT_GROUP" >&2
      fi
    fi
  fi

  if [[ "$cleanup_status" -ne 0 ]]; then
    printf 'WARNING: rollback was incomplete; inspect the Agent service account and installation paths.\n' >&2
  fi
}

handle_error() {
  local original_status=$?
  trap - ERR
  cleanup_on_error
  exit "$original_status"
}

fail() {
  printf 'ERROR: %s\n' "$*" >&2
  if [[ "$ROLLBACK_ACTIVE" -eq 1 ]]; then
    cleanup_on_error
  fi
  exit 1
}

if [[ $# -ne 1 ]]; then
  fail "usage: sudo $0 /path/to/config.json"
fi
if [[ "$(id -u)" -ne 0 ]]; then
  fail "run this installer as root"
fi

[[ ! -L "$CONFIG_DIR" ]] || fail "config directory must not be a symlink"
[[ ! -L "$STATE_DIR" ]] || fail "state directory must not be a symlink"

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
agent_dir="$(cd -- "${script_dir}/.." && pwd)"
binary_source="${agent_dir}/psz-community-agent"
unit_source="${agent_dir}/systemd/psz-community-agent.service"
sudoers_source="${agent_dir}/sudoers/psz-community-agent"
config_source="$1"

[[ -f "$config_source" && ! -L "$config_source" ]] || fail "config source must be a regular, non-symlink file"
[[ -x "$binary_source" ]] || fail "Agent binary missing; build it first with go build"
[[ -f "$unit_source" && -f "$sudoers_source" ]] || fail "systemd or sudoers source file missing"

for command_name in systemctl systemd-analyze visudo runuser install useradd userdel groupadd groupdel getent stat passwd python3; do
  command -v "$command_name" >/dev/null 2>&1 || fail "required command not found: $command_name"
done
if [[ "${PSZ_INSTALL_TEST_MODE:-0}" != "1" ]]; then
  [[ -x /usr/bin/systemctl && -x /usr/bin/sudo ]] || fail "expected /usr/bin/systemctl and /usr/bin/sudo"
fi
systemctl cat "$SERVER_UNIT" >/dev/null 2>&1 || fail "install the Dedicated Server unit $SERVER_UNIT before the Agent"
if [[ "${PSZ_INSTALL_TEST_MODE:-0}" == "1" && "${PSZ_INSTALL_TEST_SKIP_SERVER_UNIT_PREFLIGHT:-0}" == "1" ]]; then
  printf 'Skipping Dedicated Server unit preflight only in isolated installer test mode.\n' >&2
else
  python3 "${script_dir}/validate-dedicated-server-unit.py" --unit "$SERVER_UNIT" || fail "Dedicated Server unit security preflight failed"
fi
if systemctl cat "$AGENT_UNIT" >/dev/null 2>&1; then
  fail "Agent unit $AGENT_UNIT already exists; refusing to modify an existing service"
fi

for target in "$CONFIG_FILE" "$BINARY" "$UNIT_FILE" "$SUDOERS_FILE"; do
  [[ ! -e "$target" && ! -L "$target" ]] || fail "refusing to overwrite existing file: $target"
done

# Arm rollback before the first system mutation, including account creation.
ROLLBACK_ACTIVE=1
trap handle_error ERR

if ! getent group "$AGENT_GROUP" >/dev/null; then
  groupadd --system "$AGENT_GROUP" || fail "could not create service group $AGENT_GROUP"
  GROUP_CREATED=1
fi
if ! getent passwd "$AGENT_USER" >/dev/null; then
  useradd --system --gid "$AGENT_GROUP" --no-create-home --shell /usr/sbin/nologin "$AGENT_USER" || fail "could not create service account $AGENT_USER"
  USER_CREATED=1
  # Explicitly lock password authentication; do not rely on distro defaults.
  passwd --lock "$AGENT_USER" >/dev/null || fail "could not lock password for newly created account $AGENT_USER"
fi

# Keep account policy independently testable without running the full installer.
source "${script_dir}/account-guard.sh"
psz_validate_agent_account "$AGENT_USER" /usr/sbin/nologin || fail "existing $AGENT_USER account must have /usr/sbin/nologin and a locked password"

if [[ "$(id -gn "$AGENT_USER")" != "$AGENT_GROUP" ]]; then
  fail "existing $AGENT_USER account has an unexpected primary group"
fi
existing_groups="$(id -nG "$AGENT_USER")"
[[ "$existing_groups" == "$AGENT_GROUP" ]] || fail "existing $AGENT_USER account has unexpected supplementary groups"

source "${script_dir}/directory-guard.sh"

if [[ ! -e "$CONFIG_DIR" ]]; then CONFIG_DIR_CREATED=1; fi
psz_ensure_directory "$CONFIG_DIR" root root 755
if [[ ! -e "$STATE_DIR" ]]; then STATE_DIR_CREATED=1; fi
psz_ensure_directory "$STATE_DIR" "$AGENT_USER" "$AGENT_GROUP" 700

BINARY_INSTALL_ATTEMPTED=1
install -o root -g root -m 0755 "$binary_source" "$BINARY"
CONFIG_INSTALL_ATTEMPTED=1
install -o "$AGENT_USER" -g "$AGENT_GROUP" -m 0600 "$config_source" "$CONFIG_FILE"
SUDOERS_INSTALL_ATTEMPTED=1
install -o root -g root -m 0440 "$sudoers_source" "$SUDOERS_FILE"
visudo -cf "$SUDOERS_FILE"
UNIT_INSTALL_ATTEMPTED=1
unit_install_source="$unit_source"
if [[ "${PSZ_INSTALL_TEST_MODE:-0}" == "1" ]]; then
  UNIT_STAGING_FILE="$(mktemp "${INSTALL_ROOT}/.psz-community-agent.service.XXXXXX")"
  sed \
    -e "s|/usr/local/bin/psz-community-agent|${BINARY}|g" \
    -e "s|/etc/psz-community-agent/config.json|${CONFIG_FILE}|g" \
    -e "s|/var/lib/psz-community-agent|${STATE_DIR}|g" \
    "$unit_source" > "$UNIT_STAGING_FILE" || fail "could not prepare isolated test systemd unit"
  unit_install_source="$UNIT_STAGING_FILE"
fi
install -o root -g root -m 0644 "$unit_install_source" "$UNIT_FILE"
systemd-analyze verify "$UNIT_FILE"
if [[ -n "$UNIT_STAGING_FILE" ]]; then
  rm -f -- "$UNIT_STAGING_FILE"
  UNIT_STAGING_FILE=""
fi
runuser -u "$AGENT_USER" -- "$BINARY" --check-config --config "$CONFIG_FILE"
systemctl daemon-reload
SERVICE_ENABLE_ATTEMPTED=1
systemctl enable --now "$AGENT_UNIT"

trap - ERR
ROLLBACK_ACTIVE=0
printf 'Installed and started %s. Check with: systemctl status %s\n' "$AGENT_UNIT" "$AGENT_UNIT"
