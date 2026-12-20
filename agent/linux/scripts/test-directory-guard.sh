#!/usr/bin/env bash
set -Eeuo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
  printf 'Run this test as root (CI uses sudo).\\n' >&2
  exit 1
fi

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=directory-guard.sh
source "${script_dir}/directory-guard.sh"

tmp="$(mktemp -d)"
trap 'rm -rf -- "$tmp"' EXIT

# Missing directories are created with the exact requested properties.
psz_ensure_directory "$tmp/new" root root 755
[[ "$(stat -c '%U:%G:%a' -- "$tmp/new")" == "root:root:755" ]]

# Correct existing directories are accepted without changing their mode.
mkdir "$tmp/valid"
chmod 700 "$tmp/valid"
psz_ensure_directory "$tmp/valid" root root 700
[[ "$(stat -c '%a' -- "$tmp/valid")" == "700" ]]

# Incorrect mode and ownership must be rejected, not silently repaired.
mkdir "$tmp/wrong-mode"
chmod 700 "$tmp/wrong-mode"
if psz_ensure_directory "$tmp/wrong-mode" root root 755; then
  printf 'Incorrect directory mode was accepted.\\n' >&2
  exit 1
fi
[[ "$(stat -c '%a' -- "$tmp/wrong-mode")" == "700" ]]

mkdir "$tmp/wrong-owner"
chmod 755 "$tmp/wrong-owner"
chown nobody:"$(id -gn nobody)" "$tmp/wrong-owner"
if psz_ensure_directory "$tmp/wrong-owner" root root 755; then
  printf 'Incorrect directory owner was accepted.\\n' >&2
  exit 1
fi
[[ "$(stat -c '%U:%G' -- "$tmp/wrong-owner")" == "nobody:$(id -gn nobody)" ]]

# Files and symlinks are never treated as acceptable directories.
: > "$tmp/not-a-directory"
if psz_ensure_directory "$tmp/not-a-directory" root root 755; then
  printf 'Regular file was accepted as a directory.\\n' >&2
  exit 1
fi
mkdir "$tmp/target"
ln -s "$tmp/target" "$tmp/directory-link"
if psz_ensure_directory "$tmp/directory-link" root root 755; then
  printf 'Directory symlink was accepted.\\n' >&2
  exit 1
fi

printf 'Directory guard tests passed.\\n'
