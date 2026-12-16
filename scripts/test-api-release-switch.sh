#!/usr/bin/env bash
set -Eeuo pipefail

if [[ "$EUID" -ne 0 ]]; then
  echo "Run this isolated deployment test as root (CI uses sudo)." >&2
  exit 1
fi

REAL_FLOCK="$(command -v flock)"
TEST_ROOT="$(mktemp -d /tmp/psz-api-release-test.XXXXXX)"
MOCK_BIN="$TEST_ROOT/mock-bin"
MOCK_STATE="$TEST_ROOT/mock-state"
DEPLOY_ROOT="$TEST_ROOT/opt/plague-strike-api"
LOCK_PATH="$TEST_ROOT/run/lock/psz-api-deploy.lock"
TEST_SCRIPT="$TEST_ROOT/switch-api-release.sh"
mkdir -p "$MOCK_BIN" "$MOCK_STATE" "$DEPLOY_ROOT/releases"
cleanup() { rm -rf "$TEST_ROOT"; }
trap cleanup EXIT

export MOCK_STATE REAL_FLOCK
export PATH="$MOCK_BIN:$PATH"

cat >"$MOCK_BIN/systemctl" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  is-active)
    [[ -f "$MOCK_STATE/active" ]]
    ;;
  restart)
    printf 'restart\n' >>"$MOCK_STATE/systemctl.log"
    count=0
    [[ ! -f "$MOCK_STATE/restart-count" ]] || count="$(cat "$MOCK_STATE/restart-count")"
    printf '%s\n' "$((count + 1))" >"$MOCK_STATE/restart-count"
    touch "$MOCK_STATE/active"
    [[ ! -f "$MOCK_STATE/fail-restart" ]]
    ;;
  stop)
    printf 'stop\n' >>"$MOCK_STATE/systemctl.log"
    rm -f "$MOCK_STATE/active"
    ;;
  *)
    echo "Unexpected systemctl invocation: $*" >&2
    exit 90
    ;;
esac
MOCK
cat >"$MOCK_BIN/curl" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
count=0
[[ ! -f "$MOCK_STATE/restart-count" ]] || count="$(cat "$MOCK_STATE/restart-count")"
case "${MOCK_CURL_MODE:-ready}" in
  ready)
    printf '{"status":"ready"}\n'
    ;;
  fail)
    exit 22
    ;;
  fail-first-restart)
    (( count >= 2 )) || exit 22
    printf '{"status":"ready"}\n'
    ;;
  *)
    echo "Unexpected curl test mode." >&2
    exit 91
    ;;
esac
MOCK
cat >"$MOCK_BIN/sleep" <<'MOCK'
#!/usr/bin/env bash
exit 0
MOCK
cat >"$MOCK_BIN/flock" <<'MOCK'
#!/usr/bin/env bash
if [[ "${MOCK_FLOCK_FAIL:-0}" == "1" ]]; then
  exit 1
fi
exec "$REAL_FLOCK" "$@"
MOCK
chmod 0755 "$MOCK_BIN/"*

sed \
  -e "s|^ROOT=\"/opt/plague-strike-api\"$|ROOT=\"$DEPLOY_ROOT\"|" \
  -e "s|^LOCK=\"/run/lock/psz-api-deploy.lock\"$|LOCK=\"$LOCK_PATH\"|" \
  -e 's|^SERVICE="psz-api.service"$|SERVICE="psz-api-test.service"|' \
  -e 's|^HEALTH_URL="http://127.0.0.1:8080/health/ready"$|HEALTH_URL="http://127.0.0.1:18080/health/ready"|' \
  -e 's|^HEALTH_TIMEOUT_SECONDS=30$|HEALTH_TIMEOUT_SECONDS=1|' \
  scripts/switch-api-release.sh >"$TEST_SCRIPT"
chmod 0755 "$TEST_SCRIPT"

fail() { echo "FAIL: $*" >&2; exit 1; }
reset_case() {
  rm -rf "$DEPLOY_ROOT" "$MOCK_STATE"
  mkdir -p "$DEPLOY_ROOT/releases" "$MOCK_STATE"
}
make_release() {
  local id="$1"
  local dir="$DEPLOY_ROOT/releases/$id"
  mkdir -p "$dir/dist" "$dir/node_modules/pg" "$dir/migrations"
  printf 'console.log("test");\n' >"$dir/dist/server.js"
  printf '{"name":"test"}\n' >"$dir/package.json"
  printf '{"name":"test","lockfileVersion":3}\n' >"$dir/package-lock.json"
  printf '/* test migration */\n' >"$dir/migrations/001.sql"
}
run_expect() {
  local expected="$1"
  shift
  local actual=0
  if "$@"; then actual=0; else actual=$?; fi
  [[ "$actual" -eq "$expected" ]] || fail "expected exit $expected, got $actual: $*"
}

# Successful activation: the new release becomes current and is made read-only.
reset_case
make_release good-1
MOCK_CURL_MODE=ready run_expect 0 bash "$TEST_SCRIPT" good-1
[[ "$(readlink "$DEPLOY_ROOT/current")" == "$DEPLOY_ROOT/releases/good-1" ]] || fail "successful activation did not set current symlink"
[[ "$(stat -c '%a' "$DEPLOY_ROOT/releases/good-1")" == "555" ]] || fail "release directory is not read-only"
[[ "$(cat "$MOCK_STATE/systemctl.log")" == "restart" ]] || fail "successful activation did not restart only once"

# Failed new release: after readiness fails once, the previous release is restored and confirmed ready.
reset_case
make_release previous
make_release candidate
ln -s "$DEPLOY_ROOT/releases/previous" "$DEPLOY_ROOT/current"
run_expect 1 env MOCK_CURL_MODE=fail-first-restart bash "$TEST_SCRIPT" candidate
[[ "$(readlink "$DEPLOY_ROOT/current")" == "$DEPLOY_ROOT/releases/previous" ]] || fail "failed activation did not restore previous release"
[[ "$(cat "$MOCK_STATE/restart-count")" == "2" ]] || fail "rollback did not restart the previous release"
[[ "$(cat "$MOCK_STATE/systemctl.log")" == $'restart\nrestart' ]] || fail "unexpected systemctl sequence during rollback"

# Failed first deployment: no previous release means the service is stopped and current is removed.
reset_case
make_release first
run_expect 1 env MOCK_CURL_MODE=fail bash "$TEST_SCRIPT" first
[[ ! -e "$DEPLOY_ROOT/current" && ! -L "$DEPLOY_ROOT/current" ]] || fail "failed first deployment left an active symlink"
[[ "$(cat "$MOCK_STATE/systemctl.log")" == $'restart\nstop' ]] || fail "failed first deployment did not stop the service"

# Reject symlinked release contents before changing the active release.
reset_case
make_release symlinked
ln -s "$TEST_ROOT/outside" "$DEPLOY_ROOT/releases/symlinked/escape"
run_expect 1 bash "$TEST_SCRIPT" symlinked
[[ ! -e "$DEPLOY_ROOT/current" && ! -L "$DEPLOY_ROOT/current" ]] || fail "symlinked release changed current"

# Reject concurrent deployment lock acquisition without touching the active symlink.
reset_case
make_release locked
run_expect 1 env MOCK_FLOCK_FAIL=1 bash "$TEST_SCRIPT" locked
[[ ! -e "$DEPLOY_ROOT/current" && ! -L "$DEPLOY_ROOT/current" ]] || fail "lock contention changed current"

# If both the candidate and rollback fail readiness, preserve the previous pointer and report the critical state.
reset_case
make_release previous-fails
make_release candidate-fails
ln -s "$DEPLOY_ROOT/releases/previous-fails" "$DEPLOY_ROOT/current"
run_expect 1 env MOCK_CURL_MODE=fail bash "$TEST_SCRIPT" candidate-fails
[[ "$(readlink "$DEPLOY_ROOT/current")" == "$DEPLOY_ROOT/releases/previous-fails" ]] || fail "rollback failure did not leave the previous release selected"
[[ "$(cat "$MOCK_STATE/restart-count")" == "2" ]] || fail "rollback failure did not attempt both service restarts"

# Reject path traversal in the release identifier before touching deployment state.
reset_case
run_expect 2 bash "$TEST_SCRIPT" "../escape"
[[ ! -e "$DEPLOY_ROOT/current" && ! -L "$DEPLOY_ROOT/current" ]] || fail "invalid release identifier changed current"

# Reject a non-symlink current path rather than replacing an unexpected filesystem object.
reset_case
make_release blocked
printf 'do not replace\n' >"$DEPLOY_ROOT/current"
run_expect 1 bash "$TEST_SCRIPT" blocked
[[ ! -L "$DEPLOY_ROOT/current" ]] || fail "non-symlink current path was replaced"

echo "API release-switch behavioral tests passed (success, rollback, first-deploy failure, rollback failure, symlink rejection, lock contention, invalid release ID, and invalid current path)."
