#!/usr/bin/env bash
set -Eeuo pipefail

: "${DATABASE_URL:?DATABASE_URL must be set}"
: "${BACKUP_DIR:?BACKUP_DIR must be set}"

command -v pg_dump >/dev/null 2>&1 || { echo "pg_dump is required." >&2; exit 1; }
command -v pg_restore >/dev/null 2>&1 || { echo "pg_restore is required." >&2; exit 1; }

umask 077
mkdir -p -- "$BACKUP_DIR"

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
output="${BACKUP_DIR%/}/psz-${timestamp}.dump"
temporary="${output}.partial"
checksum_temporary="${output}.sha256.partial"
checksum_file="${output}.sha256"
lock_directory="${output}.lock"

if ! mkdir -- "$lock_directory"; then
  echo "Another backup is using this destination; refusing to continue." >&2
  exit 1
fi

cleanup() {
  rm -f -- "$temporary" "$checksum_temporary"
  rmdir -- "$lock_directory" 2>/dev/null || true
}
trap cleanup EXIT

if [[ -e "$output" || -e "$checksum_file" || -e "$temporary" || -e "$checksum_temporary" ]]; then
  echo "Backup destination already exists; refusing to overwrite it." >&2
  exit 1
fi

pg_dump --format=custom --no-owner --no-privileges --file="$temporary" "$DATABASE_URL"
pg_restore --list "$temporary" >/dev/null
sha256sum "$temporary" | awk -v name="$(basename "$output")" '{ print $1 "  " name }' > "$checksum_temporary"

mv -- "$temporary" "$output"
mv -- "$checksum_temporary" "$checksum_file"

printf 'Backup created: %s\n' "$output"
printf 'SHA-256 file: %s\n' "$checksum_file"
