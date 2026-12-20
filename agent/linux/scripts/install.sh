#!/usr/bin/env bash
set -Eeuo pipefail

readonly AGENT_USER="psz-agent"
readonly AGENT_GROUP="psz-agent"
readonly AGENT_UNIT="psz-community-agent.service"
readonly SERVER_UNIT="psz-dedicated-server.service"
readonly CONFIG_DIR="/etc/psz-community-agent"
readonly CONFIG_FILE="${CONFIG_DIR}/config.json"
readonly STATE_DIR="/var/lib/psz-community-agent"
readonly BINARY="/usr/local/bin/psz-community-agent"
readonly UNIT_FILE="/etc/systemd/system/${AGENT_UNIT}"
readonly SUDOERS_FILE="/etc/sudoers.d/psz-community-agent"

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

if [[ $# -ne 1 ]]; then
  fail "usage: sudo $0 /path/to/config.json"
fi
if [[ "$(id -u)" -ne 0 ]]; then
  fail "run this installer as root"
fi

# Never let install -d follow a pre-existing symlink and change an unrelated
# directory's ownership or permissions.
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

for command_name in systemctl systemd-analyze visudo runuser install useradd groupadd getent stat; do
  command -v "$command_name" >/dev/null 2>&1 || fail "required command not found: $command_name"
done
[[ -x /usr/bin/systemctl && -x /usr/bin/sudo ]] || fail "expected /usr/bin/systemctl and /usr/bin/sudo"
systemctl cat "$SERVER_UNIT" >/dev/null 2>&1 || fail "install the Dedicated Server unit $SERVER_UNIT before the Agent"
if systemctl cat "$AGENT_UNIT" >/dev/null 2>&1; then
  fail "Agent unit $AGENT_UNIT already exists; refusing to modify an existing service"
fi

for target in "$CONFIG_FILE" "$BINARY" "$UNIT_FILE" "$SUDOERS_FILE"; do
  [[ ! -e "$target" && ! -L "$target" ]] || fail "refusing to overwrite existing file: $target"
done

if ! getent group "$AGENT_GROUP" >/dev/null; then
  groupadd --system "$AGENT_GROUP"
fi
if ! getent passwd "$AGENT_USER" >/dev/null; then
  useradd --system --gid "$AGENT_GROUP" --no-create-home --shell /usr/sbin/nologin "$AGENT_USER"
else
  [[ "$(id -gn "$AGENT_USER")" == "$AGENT_GROUP" ]] || fail "existing $AGENT_USER account has an unexpected primary group"
  # A pre-existing service account must not inherit extra privileges through NSS groups.
  existing_groups="$(id -nG "$AGENT_USER")"
  [[ "$existing_groups" == "$AGENT_GROUP" ]] || fail "existing $AGENT_USER account has unexpected supplementary groups"
fi

ensure_directory() {
  local path="$1"
  local owner="$2"
  local group="$3"
  local mode="$4"

  if [[ -e "$path" ]]; then
    [[ -d "$path" && ! -L "$path" ]] || fail "existing path is not a real directory: $path"
    actual_permissions="$(stat -c '%U:%G:%a' -- "$path")"
    expected_permissions="${owner}:${group}:${mode}"
    [[ "$actual_permissions" == "$expected_permissions" ]] || fail "existing directory $path has $actual_permissions; expected $expected_permissions; refusing to change it"
    return
  fi

  install -d -o "$owner" -g "$group" -m "$mode" "$path"
}

cleanup_on_error() {
  set +e
  systemctl disable --now "$AGENT_UNIT" >/dev/null 2>&1
  rm -f "$UNIT_FILE" "$SUDOERS_FILE" "$BINARY" "$CONFIG_FILE"
  systemctl daemon-reload >/dev/null 2>&1
}
trap cleanup_on_error ERR

ensure_directory "$CONFIG_DIR" root root 755
ensure_directory "$STATE_DIR" "$AGENT_USER" "$AGENT_GROUP" 700
install -o root -g root -m 0755 "$binary_source" "$BINARY"
install -o "$AGENT_USER" -g "$AGENT_GROUP" -m 0600 "$config_source" "$CONFIG_FILE"
install -o root -g root -m 0440 "$sudoers_source" "$SUDOERS_FILE"
visudo -cf "$SUDOERS_FILE"
install -o root -g root -m 0644 "$unit_source" "$UNIT_FILE"
systemd-analyze verify "$UNIT_FILE"
runuser -u "$AGENT_USER" -- "$BINARY" --check-config --config "$CONFIG_FILE"
systemctl daemon-reload
systemctl enable --now "$AGENT_UNIT"

trap - ERR
printf 'Installed and started %s. Check with: systemctl status %s\n' "$AGENT_UNIT" "$AGENT_UNIT"
