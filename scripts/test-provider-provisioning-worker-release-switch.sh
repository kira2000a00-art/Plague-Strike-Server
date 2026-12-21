#!/usr/bin/env bash
set -Eeuo pipefail

[[ "$EUID" -eq 0 ]] || { echo "Run isolated provisioning deployment tests as root." >&2; exit 1; }
REAL_FLOCK="$(command -v flock)"
TEST_ROOT="$(mktemp -d /tmp/psz-provisioning-release-test.XXXXXX)"
MOCK_BIN="$TEST_ROOT/mock-bin"
MOCK_STATE="$TEST_ROOT/mock-state"
DEPLOY_ROOT="$TEST_ROOT/opt/plague-strike-provisioning"
LOCK_PATH="$TEST_ROOT/run/lock/psz-provider-provisioning-worker-deploy.lock"
TEST_SCRIPT="$TEST_ROOT/switch-provider-provisioning-worker-release.sh"
mkdir -p "$MOCK_BIN" "$MOCK_STATE" "$DEPLOY_ROOT/releases" "$(dirname "$LOCK_PATH")"
cleanup() { rm -rf "$TEST_ROOT"; }
trap cleanup EXIT

export MOCK_STATE REAL_FLOCK
export PATH="$MOCK_BIN:$PATH"

cat >"$MOCK_BIN/systemctl" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  cat)
    [[ "$2" == "psz-provider-provisioning-worker-test.service" ]]
    ;;
  restart)
    printf 'restart\n' >>"$MOCK_STATE/systemctl.log"
    count=0
    [[ ! -f "$MOCK_STATE/restart-count" ]] || count="$(cat "$MOCK_STATE/restart-count")"
    count="$((count + 1))"
    printf '%s\n' "$count" >"$MOCK_STATE/restart-count"
    touch "$MOCK_STATE/active"
    mode="${MOCK_RESTART_MODE:-success}"
    [[ "$mode" != "fail-all" ]] || exit 1
    [[ "$mode" != "fail-first" || "$count" -ne 1 ]] || exit 1
    ;;
  is-active)
    [[ -f "$MOCK_STATE/active" ]]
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
cat >"$MOCK_BIN/sleep" <<'MOCK'
#!/usr/bin/env bash
exit 0
MOCK
cat >"$MOCK_BIN/flock" <<'MOCK'
#!/usr/bin/env bash
[[ "${MOCK_FLOCK_FAIL:-0}" != "1" ]] || exit 1
exec "$REAL_FLOCK" "$@"
MOCK
chmod 0755 "$MOCK_BIN/"*

sed \
  -e "s|^ROOT=\"/opt/plague-strike-provisioning\"$|ROOT=\"$DEPLOY_ROOT\"|" \
  -e "s|^LOCK=\"/run/lock/psz-provider-provisioning-worker-deploy.lock\"$|LOCK=\"$LOCK_PATH\"|" \
  -e 's|^SERVICE="psz-provider-provisioning-worker.service"$|SERVICE="psz-provider-provisioning-worker-test.service"|' \
  scripts/switch-provider-provisioning-worker-release.sh >"$TEST_SCRIPT"
chmod 0755 "$TEST_SCRIPT"

fail() { echo "FAIL: $*" >&2; exit 1; }
reset_case() {
  rm -rf "$DEPLOY_ROOT" "$MOCK_STATE"
  mkdir -p "$DEPLOY_ROOT/releases" "$MOCK_STATE"
}
make_release() {
  local id="$1" dir="$DEPLOY_ROOT/releases/$1"
  mkdir -p "$dir/dist" "$dir/node_modules/pg" "$dir/migrations"
  printf 'console.log("provisioning test");\n' >"$dir/dist/provider-provisioning-worker-main.js"
  printf '{"name":"psz-provisioning-test"}\n' >"$dir/package.json"
  printf '/* migration 062 test fixture */\n' >"$dir/migrations/062_provider_resource_may_exist_capacity_marker.sql"
}
run_expect() {
  local expected="$1" actual=0
  shift
  if "$@"; then actual=0; else actual=$?; fi
  [[ "$actual" -eq "$expected" ]] || fail "expected exit $expected, got $actual: $*"
}

# New release activation.
reset_case
make_release candidate
run_expect 0 bash "$TEST_SCRIPT" candidate
[[ "$(readlink "$DEPLOY_ROOT/current")" == "$DEPLOY_ROOT/releases/candidate" ]] || fail "candidate was not activated"
[[ "$(stat -c '%a' "$DEPLOY_ROOT/releases/candidate")" == "555" ]] || fail "candidate directory is not immutable"
[[ "$(cat "$MOCK_STATE/restart-count")" == "1" ]] || fail "activation did not restart exactly once"

# Failed candidate restart must restore and restart the validated previous release.
reset_case
make_release previous
make_release candidate
ln -s "$DEPLOY_ROOT/releases/previous" "$DEPLOY_ROOT/current"
run_expect 1 env MOCK_RESTART_MODE=fail-first bash "$TEST_SCRIPT" candidate
[[ "$(readlink "$DEPLOY_ROOT/current")" == "$DEPLOY_ROOT/releases/previous" ]] || fail "rollback did not restore previous release"
[[ "$(cat "$MOCK_STATE/restart-count")" == "2" ]] || fail "rollback did not attempt a second restart"

# Failed first deployment must stop the service and remove the unusable current link.
reset_case
make_release first-fails
run_expect 1 env MOCK_RESTART_MODE=fail-all bash "$TEST_SCRIPT" first-fails
[[ ! -e "$DEPLOY_ROOT/current" && ! -L "$DEPLOY_ROOT/current" ]] || fail "failed first deployment retained current"
[[ ! -f "$MOCK_STATE/active" ]] || fail "failed first deployment left service active"
[[ "$(sed -n '1p' "$MOCK_STATE/systemctl.log")" == "restart" && "$(sed -n '2p' "$MOCK_STATE/systemctl.log")" == "stop" ]] || fail "failed first deployment did not stop the service"

# Reject a current symlink that escapes the managed releases directory.
reset_case
make_release candidate
mkdir -p "$TEST_ROOT/outside-release"
ln -s "$TEST_ROOT/outside-release" "$DEPLOY_ROOT/current"
run_expect 1 bash "$TEST_SCRIPT" candidate
[[ "$(readlink "$DEPLOY_ROOT/current")" == "$TEST_ROOT/outside-release" ]] || fail "external current symlink was changed"
[[ ! -f "$MOCK_STATE/restart-count" ]] || fail "external symlink rejection restarted the service"

# Reject a damaged previous release before replacing the current pointer.
reset_case
make_release damaged-previous
make_release candidate
rm "$DEPLOY_ROOT/releases/damaged-previous/migrations/062_provider_resource_may_exist_capacity_marker.sql"
ln -s "$DEPLOY_ROOT/releases/damaged-previous" "$DEPLOY_ROOT/current"
run_expect 1 bash "$TEST_SCRIPT" candidate
[[ "$(readlink "$DEPLOY_ROOT/current")" == "$DEPLOY_ROOT/releases/damaged-previous" ]] || fail "damaged previous release pointer was changed"
[[ ! -f "$MOCK_STATE/restart-count" ]] || fail "damaged rollback release reached service restart"

# Reject symlinks inside the candidate release.
reset_case
make_release symlinked
ln -s "$TEST_ROOT/outside-release" "$DEPLOY_ROOT/releases/symlinked/escape"
run_expect 1 bash "$TEST_SCRIPT" symlinked
[[ ! -e "$DEPLOY_ROOT/current" && ! -L "$DEPLOY_ROOT/current" ]] || fail "symlinked candidate changed current"

# Deployment lock contention must not alter the active release.
reset_case
make_release locked
run_expect 1 env MOCK_FLOCK_FAIL=1 bash "$TEST_SCRIPT" locked
[[ ! -e "$DEPLOY_ROOT/current" && ! -L "$DEPLOY_ROOT/current" ]] || fail "lock contention changed current"

# Reject an invalid release identifier.
reset_case
run_expect 2 bash "$TEST_SCRIPT" "../escape"
[[ ! -e "$DEPLOY_ROOT/current" && ! -L "$DEPLOY_ROOT/current" ]] || fail "invalid release ID changed current"

echo "Provisioning release-switch behavioral tests passed (activation, rollback, external symlink, damaged rollback release, candidate symlink, lock contention, invalid release ID, first-deploy failure and rollback failure)."
restart\\nstop' ]] || fail "failed first deployment did not stop the service"

# If both candidate activation and rollback fail, retain the previous pointer but report failure.
reset_case
make_release previous-unavailable
make_release candidate-unavailable
ln -s "$DEPLOY_ROOT/releases/previous-unavailable" "$DEPLOY_ROOT/current"
run_expect 1 env MOCK_RESTART_MODE=fail-all bash "$TEST_SCRIPT" candidate-unavailable
[[ "$(readlink "$DEPLOY_ROOT/current")" == "$DEPLOY_ROOT/releases/previous-unavailable" ]] || fail "failed rollback changed previous pointer"
[[ "$(cat "$MOCK_STATE/restart-count")" == "2" ]] || fail "failed rollback did not attempt both restarts"
[[ ! -f "$MOCK_STATE/active" ]] || fail "failed rollback incorrectly reported active service"

# Reject a current symlink that escapes the managed releases directory.
reset_case
make_release candidate
mkdir -p "$TEST_ROOT/outside-release"
ln -s "$TEST_ROOT/outside-release" "$DEPLOY_ROOT/current"
run_expect 1 bash "$TEST_SCRIPT" candidate
[[ "$(readlink "$DEPLOY_ROOT/current")" == "$TEST_ROOT/outside-release" ]] || fail "external current symlink was changed"
[[ ! -f "$MOCK_STATE/restart-count" ]] || fail "external symlink rejection restarted the service"

# Reject a damaged previous release before replacing the current pointer.
reset_case
make_release damaged-previous
make_release candidate
rm "$DEPLOY_ROOT/releases/damaged-previous/migrations/062_provider_resource_may_exist_capacity_marker.sql"
ln -s "$DEPLOY_ROOT/releases/damaged-previous" "$DEPLOY_ROOT/current"
run_expect 1 bash "$TEST_SCRIPT" candidate
[[ "$(readlink "$DEPLOY_ROOT/current")" == "$DEPLOY_ROOT/releases/damaged-previous" ]] || fail "damaged previous release pointer was changed"
[[ ! -f "$MOCK_STATE/restart-count" ]] || fail "damaged rollback release reached service restart"

# Reject symlinks inside the candidate release.
reset_case
make_release symlinked
ln -s "$TEST_ROOT/outside-release" "$DEPLOY_ROOT/releases/symlinked/escape"
run_expect 1 bash "$TEST_SCRIPT" symlinked
[[ ! -e "$DEPLOY_ROOT/current" && ! -L "$DEPLOY_ROOT/current" ]] || fail "symlinked candidate changed current"

# Deployment lock contention must not alter the active release.
reset_case
make_release locked
run_expect 1 env MOCK_FLOCK_FAIL=1 bash "$TEST_SCRIPT" locked
[[ ! -e "$DEPLOY_ROOT/current" && ! -L "$DEPLOY_ROOT/current" ]] || fail "lock contention changed current"

# Reject an invalid release identifier.
reset_case
run_expect 2 bash "$TEST_SCRIPT" "../escape"
[[ ! -e "$DEPLOY_ROOT/current" && ! -L "$DEPLOY_ROOT/current" ]] || fail "invalid release ID changed current"

echo "Provisioning release-switch behavioral tests passed (activation, rollback, external symlink, damaged rollback release, candidate symlink, lock contention, invalid release ID)."
