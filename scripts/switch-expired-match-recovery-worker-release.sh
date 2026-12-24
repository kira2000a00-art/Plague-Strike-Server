#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="/opt/plague-strike-recovery"
RELEASES="$ROOT/releases"
CURRENT="$ROOT/current"
SERVICE="psz-expired-match-recovery-worker.service"
LOCK="/run/lock/psz-expired-match-recovery-deploy.lock"

usage() {
  echo "Usage: sudo $0 <release-id>" >&2
  exit 2
}

[[ $# -eq 1 ]] || usage
RELEASE_ID="$1"
[[ "$RELEASE_ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$ ]] || {
  echo "Invalid release id." >&2
  exit 2
}
[[ "$EUID" -eq 0 ]] || {
  echo "Run this script as root (normally via sudo)." >&2
  exit 1
}

RELEASE_DIR="$RELEASES/$RELEASE_ID"
[[ -d "$RELEASE_DIR" && ! -L "$RELEASE_DIR" ]] || {
  echo "Release directory does not exist: $RELEASE_DIR" >&2
  exit 1
}
[[ -f "$RELEASE_DIR/dist/expired-match-recovery-worker-main.js" ]] || {
  echo "Release is missing the compiled recovery worker entry point." >&2
  exit 1
}
[[ -f "$RELEASE_DIR/package.json" && -d "$RELEASE_DIR/node_modules/pg" ]] || {
  echo "Release is missing package metadata or production dependencies." >&2
  exit 1
}
[[ -f "$RELEASE_DIR/migrations/032_expired_match_recovery_scan_cursor.sql" \
  && -f "$RELEASE_DIR/migrations/033_expired_match_recovery_shards.sql" ]] || {
  echo "Release is missing required recovery migrations 032/033." >&2
  exit 1
}
if [[ -n "$(find "$RELEASE_DIR" -type l -print -quit)" ]]; then
  echo "Release tree must not contain symlinks." >&2
  exit 1
fi

install -d -o root -g root -m 0755 "$ROOT" "$RELEASES"
RELEASE_REAL="$(realpath -e "$RELEASE_DIR")"
[[ "$RELEASE_REAL" == "$RELEASES/$RELEASE_ID" ]] || {
  echo "Release path resolves outside the expected releases directory." >&2
  exit 1
}
exec 9>"$LOCK"
flock -n 9 || {
  echo "Another recovery-worker release switch is already running." >&2
  exit 1
}
if [[ -L "$CURRENT" && "$(readlink -f "$CURRENT")" == "$RELEASE_REAL" ]]; then
  echo "Release is already active; refusing to modify it in place." >&2
  exit 1
fi

systemctl cat "$SERVICE" >/dev/null 2>&1 || {
  echo "Recovery worker systemd unit is not installed." >&2
  exit 1
}

service_is_running() {
  local active_state sub_state main_pid
  active_state="$(systemctl show "$SERVICE" --property=ActiveState --value)" || return 1
  sub_state="$(systemctl show "$SERVICE" --property=SubState --value)" || return 1
  main_pid="$(systemctl show "$SERVICE" --property=MainPID --value)" || return 1
  [[ "$active_state" == "active" && "$sub_state" == "running" &&
     "$main_pid" =~ ^[1-9][0-9]*$ ]]
}

chown -R root:root "$RELEASE_DIR"
find "$RELEASE_DIR" -type d -exec chmod 0555 {} +
find "$RELEASE_DIR" -type f -exec chmod a-w {} +

PREVIOUS_TARGET=""
if [[ -L "$CURRENT" ]]; then
  PREVIOUS_REAL="$(realpath -e "$CURRENT")" || {
    echo "Current release symlink is dangling or cannot be resolved; refusing to switch." >&2
    exit 1
  }
  case "$PREVIOUS_REAL" in
    "$RELEASES"/*) ;;
    *)
      echo "Current release symlink resolves outside the managed releases directory; refusing to switch." >&2
      exit 1
      ;;
  esac
  PREVIOUS_ID="${PREVIOUS_REAL##*/}"
  [[ "$PREVIOUS_ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$ && -d "$PREVIOUS_REAL" && ! -L "$PREVIOUS_REAL" ]] || {
    echo "Current release symlink does not resolve to a valid managed release; refusing to switch." >&2
    exit 1
  }
  [[ "$(realpath -e "$RELEASES")/$PREVIOUS_ID" == "$PREVIOUS_REAL" ]] || {
    echo "Current release is not a direct child of the managed releases directory; refusing to switch." >&2
    exit 1
  }
  if [[ -n "$(find "$PREVIOUS_REAL" -type l -print -quit)" ]]; then
    echo "Previous release tree contains symlinks; refusing to use it for rollback." >&2
    exit 1
  fi
  [[ -f "$PREVIOUS_REAL/dist/expired-match-recovery-worker-main.js" \
    && -f "$PREVIOUS_REAL/package.json" \
    && -d "$PREVIOUS_REAL/node_modules/pg" \
    && -f "$PREVIOUS_REAL/migrations/032_expired_match_recovery_scan_cursor.sql" \
    && -f "$PREVIOUS_REAL/migrations/033_expired_match_recovery_shards.sql" ]] || {
    echo "Previous release is incomplete; refusing to use it for rollback." >&2
    exit 1
  }
  PREVIOUS_TARGET="$PREVIOUS_REAL"
elif [[ -e "$CURRENT" ]]; then
  echo "$CURRENT exists but is not a symlink; refusing to replace it." >&2
  exit 1
fi

TEMP_LINK="$ROOT/.current.new.$$"
ROLLBACK_LINK="$ROOT/.current.rollback.$$"
cleanup() {
  rm -f "$TEMP_LINK" "$ROLLBACK_LINK"
}
trap cleanup EXIT

switch_to() {
  local target="$1"
  local temp="$2"
  ln -s "$target" "$temp"
  mv -Tf "$temp" "$CURRENT"
}

switch_to "$RELEASE_DIR" "$TEMP_LINK"

if systemctl restart "$SERVICE" && sleep 3 && service_is_running; then
  echo "Expired-match recovery worker release activated: $RELEASE_ID"
  exit 0
fi

echo "New recovery worker release failed to become active; attempting rollback." >&2
if [[ -n "$PREVIOUS_TARGET" ]]; then
  switch_to "$PREVIOUS_TARGET" "$ROLLBACK_LINK"
  if systemctl restart "$SERVICE" && sleep 3 && service_is_running; then
    echo "Rollback restored previous recovery worker release: $PREVIOUS_TARGET" >&2
  else
    echo "CRITICAL: previous recovery worker release could not be confirmed active." >&2
  fi
else
  systemctl stop "$SERVICE" || true
  rm -f "$CURRENT"
  echo "No previous release existed; service stopped and current link removed." >&2
fi
exit 1
