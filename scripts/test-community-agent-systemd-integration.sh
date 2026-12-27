#!/usr/bin/env bash
set -euo pipefail

# Destructive-path guard: this test writes only synthetic credentials and a
# temporary systemd unit, and refuses to run without an explicit disposable-VM marker.
MARKER=/etc/psz-community-agent-integration-test
EXPECTED_MARKER='PLAGUE_STRIKE_ZOMBIE_DISPOSABLE_VM=YES'
CREDENTIAL_DIR=/etc/plague-strike/credentials
CREDENTIAL_PATH="$CREDENTIAL_DIR/COMMUNITY_AGENT_TOKEN"
LOCK_PATH="$CREDENTIAL_DIR/.COMMUNITY_AGENT_TOKEN.lock"
UNIT=psz-community-agent-integration-test.service
UNIT_PATH="/etc/systemd/system/$UNIT"
FAILURE_UNIT=psz-community-agent-integration-failure-test.service
FAILURE_UNIT_PATH="/etc/systemd/system/$FAILURE_UNIT"
HELPER="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/rotate-community-agent-credential.py"

fail() { echo "integration test: $*" >&2; exit 1; }
[[ "$EUID" -eq 0 ]] || fail "run as root inside a disposable Linux VM"
[[ -f "$MARKER" && ! -L "$MARKER" ]] || fail "missing regular disposable-VM marker: $MARKER"
[[ "$(stat -c '%u' "$MARKER")" == 0 ]] || fail "disposable-VM marker must be root-owned"
marker_mode="$(stat -c '%a' "$MARKER")"
(( (8#$marker_mode & 0077) == 0 )) || fail "disposable-VM marker must not be accessible by group/other"
grep -Fxq "$EXPECTED_MARKER" "$MARKER" || fail "disposable-VM marker content does not match"
command -v systemctl >/dev/null || fail "systemctl is unavailable"
command -v python3 >/dev/null || fail "python3 is unavailable"
systemctl show --property=Version --value >/dev/null 2>&1 || fail "systemd system manager is unavailable"
[[ ! -e "$UNIT_PATH" && ! -L "$UNIT_PATH" ]] || fail "$UNIT already exists; refusing to overwrite it"
[[ -z "$(systemctl list-units --all --full --no-legend "$UNIT" 2>/dev/null)" ]] || fail "$UNIT is already loaded; refusing to touch it"
[[ -z "$(systemctl list-unit-files --all --no-legend "$UNIT" 2>/dev/null)" ]] || fail "$UNIT is already installed; refusing to touch it"
[[ ! -e "$FAILURE_UNIT_PATH" && ! -L "$FAILURE_UNIT_PATH" ]] || fail "$FAILURE_UNIT already exists; refusing to overwrite it"
[[ -z "$(systemctl list-units --all --full --no-legend "$FAILURE_UNIT" 2>/dev/null)" ]] || fail "$FAILURE_UNIT is already loaded; refusing to touch it"
[[ -z "$(systemctl list-unit-files --all --no-legend "$FAILURE_UNIT" 2>/dev/null)" ]] || fail "$FAILURE_UNIT is already installed; refusing to touch it"
[[ ! -e "$CREDENTIAL_PATH" && ! -L "$CREDENTIAL_PATH" ]] || fail "credential path already exists; refusing to overwrite it"

created_plague_dir=0
created_credential_dir=0
created_credential=0
created_unit=0
created_failure_unit=0
cleanup() {
  if [[ "$created_unit" -eq 1 ]]; then
    systemctl stop "$UNIT" >/dev/null 2>&1 || true
    systemctl disable "$UNIT" >/dev/null 2>&1 || true
    rm -f "$UNIT_PATH"
  fi
  if [[ "$created_failure_unit" -eq 1 ]]; then
    systemctl stop "$FAILURE_UNIT" >/dev/null 2>&1 || true
    systemctl disable "$FAILURE_UNIT" >/dev/null 2>&1 || true
    rm -f "$FAILURE_UNIT_PATH"
  fi
  if [[ "$created_unit" -eq 1 || "$created_failure_unit" -eq 1 ]]; then
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  if [[ "$created_credential" -eq 1 ]]; then rm -f "$CREDENTIAL_PATH"; fi
  if [[ "$created_credential_dir" -eq 1 ]]; then
    # The helper intentionally retains its flock inode; remove it only when
    # this harness created the containing credential directory.
    rm -f "$LOCK_PATH"
    rmdir "$CREDENTIAL_DIR" 2>/dev/null || true
  fi
  if [[ "$created_plague_dir" -eq 1 ]]; then rmdir /etc/plague-strike 2>/dev/null || true; fi
}
trap cleanup EXIT

if [[ -L /etc/plague-strike ]]; then fail "/etc/plague-strike must not be a symlink"; fi
if [[ ! -d /etc/plague-strike ]]; then
  install -d -o root -g root -m 0755 /etc/plague-strike
  created_plague_dir=1
fi
[[ "$(stat -c '%u' /etc/plague-strike)" == 0 ]] || fail "/etc/plague-strike must be root-owned"
parent_mode="$(stat -c '%a' /etc/plague-strike)"
(( (8#$parent_mode & 0022) == 0 )) || fail "/etc/plague-strike must not be group/world writable"
[[ ! -L "$CREDENTIAL_DIR" ]] || fail "credential directory must not be a symlink"
if [[ ! -d "$CREDENTIAL_DIR" ]]; then
  install -d -o root -g root -m 0750 "$CREDENTIAL_DIR"
  created_credential_dir=1
fi
[[ "$(stat -c '%u' "$CREDENTIAL_DIR")" == 0 ]] || fail "credential directory is not root-owned"
dir_mode="$(stat -c '%a' "$CREDENTIAL_DIR")"
(( (8#$dir_mode & 0022) == 0 )) || fail "credential directory is group/world writable"

TOKEN_OLD="psza_$(printf 'a%.0s' {1..43})"
TOKEN_NEW="psza_$(printf 'b%.0s' {1..43})"
TOKEN_REJECTED="psza_$(printf 'c%.0s' {1..43})"

write_fixture_unit() {
  local expected_hash="$1"
  created_unit=1
  cat > "$UNIT_PATH" <<UNITFILE
[Unit]
Description=Disposable Plague-Strike-Zombie Community Agent credential integration fixture
[Service]
Type=simple
LoadCredential=COMMUNITY_AGENT_TOKEN:$CREDENTIAL_PATH
Environment=EXPECTED_CREDENTIAL_SHA256=$expected_hash
ExecStartPre=/usr/bin/python3 -c "import hashlib,os,sys; p=os.path.join(os.environ['CREDENTIALS_DIRECTORY'],'COMMUNITY_AGENT_TOKEN'); actual=hashlib.sha256(open(p,'rb').read()).hexdigest(); sys.exit(1) if actual != os.environ['EXPECTED_CREDENTIAL_SHA256'] else sys.exit(0)"
ExecStart=/usr/bin/python3 -c "import time; time.sleep(3600)"
UNITFILE
  chmod 0644 "$UNIT_PATH"
  systemctl daemon-reload
}

hash_token() { printf '%s' "$1" | sha256sum | awk '{print $1}'; }

created_credential=1
printf '%s' "$TOKEN_OLD" > "$CREDENTIAL_PATH"
chown root:root "$CREDENTIAL_PATH"
chmod 0400 "$CREDENTIAL_PATH"
write_fixture_unit "$(hash_token "$TOKEN_OLD")"
systemctl start "$UNIT"
systemctl is-active --quiet "$UNIT" || fail "fixture unit did not start with the initial credential"

# Update the fixture expectation before rotating, so the restarted process
# accepts TOKEN_NEW rather than deliberately rejecting the successful path.
write_fixture_unit "$(hash_token "$TOKEN_NEW")"

printf '%s\n' "$TOKEN_NEW" | python3 "$HELPER" --unit "$UNIT"
[[ "$(cat "$CREDENTIAL_PATH")" == "$TOKEN_NEW" ]] || fail "helper did not install the replacement credential"
systemctl is-active --quiet "$UNIT" || fail "fixture unit is not active after credential reload"

# A separate fixture unit fails synchronously in ExecStartPre. This makes
# restart failure deterministic and lets the helper exercise credential rollback.
write_failure_fixture_unit() {
  created_failure_unit=1
  cat > "$FAILURE_UNIT_PATH" <<UNITFILE
[Unit]
Description=Disposable Plague-Strike-Zombie Community Agent failure fixture
[Service]
Type=simple
LoadCredential=COMMUNITY_AGENT_TOKEN:$CREDENTIAL_PATH
ExecStartPre=/usr/bin/false
ExecStart=/usr/bin/python3 -c "import time; time.sleep(3600)"
UNITFILE
  chmod 0644 "$FAILURE_UNIT_PATH"
  systemctl daemon-reload
}
write_failure_fixture_unit
set +e
printf '%s\\n' "$TOKEN_REJECTED" | python3 "$HELPER" --unit "$FAILURE_UNIT"
handoff_status=$?
set -e
[[ "$handoff_status" -ne 0 ]] || fail "helper unexpectedly accepted the deliberately rejected credential"
[[ "$(cat "$CREDENTIAL_PATH")" == "$TOKEN_NEW" ]] || fail "failed restart did not restore the prior credential"

# The original fixture must still restart with the restored credential.
systemctl restart "$UNIT"
systemctl is-active --quiet "$UNIT" || fail "fixture unit did not recover with the restored credential"

echo "PASS: systemd LoadCredential reload, successful rotation, failed-start rollback, and recovery"
