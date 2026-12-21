#!/usr/bin/env bash
set -Eeuo pipefail

[[ "$EUID" -eq 0 ]] || { echo "Run isolated recovery deployment tests as root." >&2; exit 1; }
REAL_FLOCK="$(command -v flock)"
TEST_ROOT="$(mktemp -d /tmp/psz-recovery-release-test.XXXXXX)"
MOCK_BIN="$TEST_ROOT/mock-bin"
MOCK_STATE="$TEST_ROOT/mock-state"
DEPLOY_ROOT="$TEST_ROOT/opt/plague-strike-recovery"
LOCK_PATH="$TEST_ROOT/run/lock/psz-expired-match-recovery-deploy.lock"
TEST_SCRIPT="$TEST_ROOT/switch-expired-match-recovery-worker-release.sh"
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
    [[ "$2" == "psz-expired-match-recovery-worker-test.service" ]]
    ;;
  restart)
    printf 'restart\n' >>"$MOCK_STATE/systemctl.log"
    count=0
    [[ ! -f "$MOCK_STATE/restart-count" ]] || count="$(cat "$MOCK_STATE/restart-count")"
    count="$((count + 1))"
    printf '%s\n' "$count" >"$MOCK_STATE/restart-count"
    mode="${MOCK_RESTART_MODE:-success}"
    [[ "$mode" != "fail-all" ]] || exit 1
    [[ "$mode" != "fail-first" || "$count" -ne 1 ]] || exit 1
    touch "$MOCK_STATE/active"
    ;;
  show)
    [[ -f "$MOCK_STATE/active" ]] || exit 1
    case "$3" in
      --property=ActiveState)
        if [[ -f "$MOCK_STATE/fail-active-once" ]]; then
          rm "$MOCK_STATE/fail-active-once"
          printf 'activating\n'
        else
          printf 'active\n'
        fi
        ;;
      --property=SubState)
        if [[ -f "$MOCK_STATE/fail-substate-once" ]]; then
          rm "$MOCK_STATE/fail-substate-once"
          printf 'auto-restart\n'
        else
          printf 'running\n'
        fi
        ;;
      --property=MainPID)
        if [[ -f "$MOCK_STATE/fail-mainpid-once" ]]; then
          rm "$MOCK_STATE/fail-mainpid-once"
          printf '0\n'
        else
          printf '4242\n'
        fi
        ;;
      *) exit 91 ;;
    esac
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
  -e "s|^ROOT=\"/opt/plague-strike-recovery\"$|ROOT=\"$DEPLOY_ROOT\"|" \
  -e "s|^LOCK=\"/run/lock/psz-expired-match-recovery-deploy.lock\"$|LOCK=\"$LOCK_PATH\"|" \
  -e 's|^SERVICE="psz-expired-match-recovery-worker.service"$|SERVICE="psz-expired-match-recovery-worker-test.service"|' \
  scripts/switch-expired-match-recovery-worker-release.sh >"$TEST_SCRIPT"
chmod 0755 "$TEST_SCRIPT"

fail() { echo "FAIL: $*" >&2; exit 1; }
reset_case() {
  rm -rf "$DEPLOY_ROOT" "$MOCK_STATE"
  mkdir -p "$DEPLOY_ROOT/releases" "$MOCK_STATE"
}
make_release() {
  local id="$1" dir="$DEPLOY_ROOT/releases/$1"
  mkdir -p "$dir/dist" "$dir/node_modules/pg" "$dir/migrations"
  printf 'console.log("recovery test");\n' >"$dir/dist/expired-match-recovery-worker-main.js"
  printf '{"name":"psz-recovery-test"}\n' >"$dir/package.json"
  printf '/* migration 032 test fixture */\n' >"$dir/migrations/032_expired_match_recovery_scan_cursor.sql"
  printf '/* migration 033 test fixture */\n' >"$dir/migrations/033_expired_match_recovery_shards.sql"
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

# A successful restart command is not enough: reject each unhealthy systemd readiness field and roll back.
for readiness_failure in active substate mainpid; do
  reset_case
  make_release previous
  make_release candidate
  ln -s "$DEPLOY_ROOT/releases/previous" "$DEPLOY_ROOT/current"
  touch "$MOCK_STATE/fail-${readiness_failure}-once"
  run_expect 1 bash "$TEST_SCRIPT" candidate
  [[ "$(readlink "$DEPLOY_ROOT/current")" == "$DEPLOY_ROOT/releases/previous" ]] || fail "$readiness_failure readiness failure did not restore previous release"
  [[ "$(cat "$MOCK_STATE/restart-count")" == "2" ]] || fail "$readiness_failure readiness failure did not restart rollback release"
done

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

# Reject a previous release missing either required migration.
reset_case
make_release damaged-previous
make_release candidate
rm "$DEPLOY_ROOT/releases/damaged-previous/migrations/033_expired_match_recovery_shards.sql"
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

# If candidate activation and rollback fail, retain previous pointer but report failure.
reset_case
make_release previous-unavailable
make_release candidate-unavailable
ln -s "$DEPLOY_ROOT/releases/previous-unavailable" "$DEPLOY_ROOT/current"
run_expect 1 env MOCK_RESTART_MODE=fail-all bash "$TEST_SCRIPT" candidate-unavailable
[[ "$(readlink "$DEPLOY_ROOT/current")" == "$DEPLOY_ROOT/releases/previous-unavailable" ]] || fail "failed rollback changed previous pointer"
[[ "$(cat "$MOCK_STATE/restart-count")" == "2" ]] || fail "failed rollback did not attempt both restarts"
[[ ! -f "$MOCK_STATE/active" ]] || fail "failed rollback incorrectly reported active service"

echo "Recovery worker release-switch behavioral tests passed (activation, rollback, external symlink, damaged rollback release, candidate symlink, lock contention, invalid release ID, first-deploy failure and rollback failure)."
