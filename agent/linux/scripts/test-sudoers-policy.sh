#!/usr/bin/env bash
set -Eeuo pipefail

policy="${1:-agent/linux/sudoers/psz-community-agent}"
tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

expected_policy() {
  cat <<'EOF'
psz-agent ALL=(root) NOPASSWD: /usr/bin/systemctl start psz-dedicated-server.service
psz-agent ALL=(root) NOPASSWD: /usr/bin/systemctl stop psz-dedicated-server.service
psz-agent ALL=(root) NOPASSWD: /usr/bin/systemctl restart psz-dedicated-server.service
psz-agent ALL=(root) NOPASSWD: /usr/bin/systemctl show -p ActiveState --value psz-dedicated-server.service
psz-agent ALL=(root) NOPASSWD: /usr/bin/systemctl show -p InvocationID --value psz-dedicated-server.service
EOF
}

validate_policy() {
  local candidate="$1"
  local actual
  actual="$(sed '/^[[:space:]]*#/d; /^[[:space:]]*$/d' "$candidate")" || return 1
  [[ "$actual" == "$(expected_policy)" ]]
}

if ! validate_policy "$policy"; then
  printf 'Sudoers policy differs from the exact Agent command allowlist.\n' >&2
  exit 1
fi

expected_policy > "$tmp/expected"
{
  expected_policy
  printf '%s\n' 'psz-agent ALL=(root) NOPASSWD: ALL'
} > "$tmp/wildcard"
if validate_policy "$tmp/wildcard"; then
  printf 'Wildcard sudo rule was accepted.\n' >&2
  exit 1
fi

{
  expected_policy
  printf '%s\n' 'other-user ALL=(root) NOPASSWD: /usr/bin/id'
} > "$tmp/extra-principal"
if validate_policy "$tmp/extra-principal"; then
  printf 'Additional principal rule was accepted.\n' >&2
  exit 1
fi

sed 's/psz-dedicated-server.service/another.service/' "$tmp/expected" > "$tmp/other-unit"
if validate_policy "$tmp/other-unit"; then
  printf 'Different systemd unit was accepted.\n' >&2
  exit 1
fi

printf 'Agent sudoers allowlist tests passed.\n'
