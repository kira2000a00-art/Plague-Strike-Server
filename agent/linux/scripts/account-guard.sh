#!/usr/bin/env bash
# Validate that the Agent account cannot obtain an interactive shell or
# authenticate with a password. Existing accounts are rejected, not modified.
psz_validate_agent_account() {
  if [[ $# -ne 2 ]]; then
    printf 'ERROR: psz_validate_agent_account expects USER EXPECTED_SHELL\n' >&2
    return 2
  fi

  local username="$1"
  local expected_shell="$2"
  local passwd_entry
  local actual_shell
  local status_line
  local status_user
  local password_status

  passwd_entry="$(getent passwd "$username")" || {
    printf 'ERROR: account not found: %s\n' "$username" >&2
    return 1
  }
  IFS=: read -r _ _ _ _ _ _ actual_shell <<< "$passwd_entry"
  if [[ "$actual_shell" != "$expected_shell" ]]; then
    printf 'ERROR: account %s has shell %s; expected %s\n' "$username" "$actual_shell" "$expected_shell" >&2
    return 1
  fi

  status_line="$(passwd -S "$username")" || {
    printf 'ERROR: cannot inspect password status for %s\n' "$username" >&2
    return 1
  }
  read -r status_user password_status _ <<< "$status_line"
  if [[ "$status_user" != "$username" || "$password_status" != "L" ]]; then
    printf 'ERROR: account %s password must be locked (passwd status L)\n' "$username" >&2
    return 1
  fi
}
