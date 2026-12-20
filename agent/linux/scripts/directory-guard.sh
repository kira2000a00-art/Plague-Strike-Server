#!/usr/bin/env bash
# Validate an existing service directory without silently changing its security
# properties, or create a missing directory with the requested ownership/mode.
psz_ensure_directory() {
  if [[ $# -ne 4 ]]; then
    printf 'ERROR: psz_ensure_directory expects PATH OWNER GROUP MODE\\n' >&2
    return 2
  fi

  local path="$1"
  local owner="$2"
  local group="$3"
  local mode="$4"

  if [[ -e "$path" || -L "$path" ]]; then
    if [[ ! -d "$path" || -L "$path" ]]; then
      printf 'ERROR: existing path is not a real directory: %s\\n' "$path" >&2
      return 1
    fi

    local actual_permissions
    local expected_permissions
    actual_permissions="$(stat -c '%U:%G:%a' -- "$path")" || return
    expected_permissions="${owner}:${group}:${mode}"
    if [[ "$actual_permissions" != "$expected_permissions" ]]; then
      printf 'ERROR: existing directory %s has %s; expected %s; refusing to change it\\n' "$path" "$actual_permissions" "$expected_permissions" >&2
      return 1
    fi
    return 0
  fi

  install -d -o "$owner" -g "$group" -m "$mode" "$path"
}
