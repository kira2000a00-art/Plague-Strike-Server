#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="/opt/plague-strike-api"
RELEASES="$ROOT/releases"
CURRENT="$ROOT/current"
SERVICE="psz-api.service"
LOCK="/run/lock/psz-api-deploy.lock"
HEALTH_URL="http://127.0.0.1:8080/health/ready"
HEALTH_TIMEOUT_SECONDS=30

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
for command in realpath install chown chmod find flock systemctl curl grep readlink dirname ln mv rm sleep; do
  command -v "$command" >/dev/null 2>&1 || {
    echo "Required command is missing: $command" >&2
    exit 1
  }
done

RELEASE_DIR="$RELEASES/$RELEASE_ID"
[[ -d "$RELEASE_DIR" && ! -L "$RELEASE_DIR" ]] || {
  echo "Release directory does not exist or is a symlink: $RELEASE_DIR" >&2
  exit 1
}
[[ -f "$RELEASE_DIR/dist/server.js" ]] || {
  echo "Release is missing the compiled API entry point." >&2
  exit 1
}
[[ -f "$RELEASE_DIR/package.json" && -f "$RELEASE_DIR/package-lock.json" && \
   -d "$RELEASE_DIR/node_modules/pg" && -d "$RELEASE_DIR/migrations" ]] || {
  echo "Release is missing package metadata, production dependencies, or migration files." >&2
  exit 1
}
# Release trees must be self-contained: symlinks could make runtime code or dependencies
# resolve outside the managed release and bypass the immutable-permissions policy.
if find "$RELEASE_DIR" -type l -print -quit | grep -q .; then
  echo "Release contains symlinks; install a self-contained release tree." >&2
  exit 1
fi

install -d -o root -g root -m 0755 "$ROOT" "$RELEASES" "$(dirname "$LOCK")"
RELEASE_REAL="$(realpath -e "$RELEASE_DIR")"
[[ "$RELEASE_REAL" == "$RELEASES/$RELEASE_ID" ]] || {
  echo "Release path resolves outside the expected releases directory." >&2
  exit 1
}
exec 9>"$LOCK"
flock -n 9 || {
  echo "Another API release switch is already running." >&2
  exit 1
}
if [[ -L "$CURRENT" && "$(readlink -f "$CURRENT")" == "$RELEASE_REAL" ]]; then
  echo "Release is already active; refusing to modify it in place." >&2
  exit 1
fi

PREVIOUS_TARGET=""
if [[ -L "$CURRENT" ]]; then
  PREVIOUS_TARGET="$(readlink "$CURRENT")"
  PREVIOUS_REAL="$(realpath -e "$CURRENT")"
  [[ "$PREVIOUS_REAL" == "$RELEASES/"* && -f "$PREVIOUS_REAL/dist/server.js" ]] || {
    echo "Current API symlink does not resolve to a valid managed release." >&2
    exit 1
  }
elif [[ -e "$CURRENT" ]]; then
  echo "$CURRENT exists but is not a symlink; refusing to replace it." >&2
  exit 1
fi

# Releases are immutable to the service account and other unprivileged users.
chown -R root:root "$RELEASE_DIR"
find "$RELEASE_DIR" -type d -exec chmod 0555 {} +
find "$RELEASE_DIR" -type f -exec chmod a-w {} +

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

wait_until_ready() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT_SECONDS))
  while (( SECONDS < deadline )); do
    if systemctl is-active --quiet "$SERVICE" && \
       curl --fail --silent --show-error --max-time 2 "$HEALTH_URL" 2>/dev/null | \
         grep -q '"status":"ready"'; then
      return 0
    fi
    sleep 1
  done
  return 1
}

switch_to "$RELEASE_DIR" "$TEMP_LINK"

if systemctl restart "$SERVICE" && wait_until_ready; then
  echo "API release activated and readiness confirmed: $RELEASE_ID"
  exit 0
fi

echo "New API release failed readiness; attempting rollback." >&2
if [[ -n "$PREVIOUS_TARGET" ]]; then
  switch_to "$PREVIOUS_TARGET" "$ROLLBACK_LINK"
  if systemctl restart "$SERVICE" && wait_until_ready; then
    echo "Rollback restored previous API release and readiness: $PREVIOUS_TARGET" >&2
  else
    echo "CRITICAL: previous API release could not be confirmed ready." >&2
  fi
else
  systemctl stop "$SERVICE" || true
  rm -f "$CURRENT"
  echo "No previous API release existed; service stopped and current link removed." >&2
fi
exit 1
