#!/usr/bin/env bash
set -Eeuo pipefail

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=account-guard.sh
source "${script_dir}/account-guard.sh"

account_shell="/usr/sbin/nologin"
account_status="L"
getent() {
  [[ "$1" == "passwd" && "$2" == "psz-agent" ]] || return 2
  printf 'psz-agent:x:998:998:Agent:/nonexistent:%s\n' "$account_shell"
}
passwd() {
  [[ "$1" == "-S" && "$2" == "psz-agent" ]] || return 2
  printf 'psz-agent %s 2026-01-01 0 99999 7 -1\n' "$account_status"
}

psz_validate_agent_account psz-agent /usr/sbin/nologin

account_shell="/bin/bash"
if psz_validate_agent_account psz-agent /usr/sbin/nologin; then
  printf 'Interactive shell was accepted.\n' >&2
  exit 1
fi

account_shell="/usr/sbin/nologin"
for account_status in P NP; do
  if psz_validate_agent_account psz-agent /usr/sbin/nologin; then
    printf 'Unlocked password status %s was accepted.\n' "$account_status" >&2
    exit 1
  fi
done

account_status="L"
if psz_validate_agent_account missing-user /usr/sbin/nologin; then
  printf 'Missing account was accepted.\n' >&2
  exit 1
fi

printf 'Agent account guard tests passed.\n'
