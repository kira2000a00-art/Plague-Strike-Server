#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ARTIFACT_DIR="$ROOT/artifacts"
WORK_DIR="$(mktemp -d)"
PACKAGE_DIR="$WORK_DIR/psz-community-agent"

cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

node -e 'const fs=require("node:fs"); const p=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); if (!/^\d+\.\d+\.\d+([+-][A-Za-z0-9.-]+)?$/.test(p.version)) process.exit(1); process.stdout.write(p.version)' "$ROOT/package.json" >/dev/null

npm run build --prefix "$ROOT"

mkdir -p "$PACKAGE_DIR/dist" "$PACKAGE_DIR/ops/systemd" "$PACKAGE_DIR/ops/polkit" "$PACKAGE_DIR/ops/scripts" "$ARTIFACT_DIR"

AGENT_FILES=(
  community-agent-daemon-main.js
  community-agent-daemon.js
  community-agent-runtime-config.js
  community-agent-command-journal.js
  community-agent-command-processor.js
  community-agent-http-client.js
  community-agent-runtime-loop.js
  community-agent-systemd-supervisor.js
)

for file in "${AGENT_FILES[@]}"; do
  source_file="$ROOT/dist/$file"
  test -s "$source_file"
  cp "$source_file" "$PACKAGE_DIR/dist/$file"
  node --check "$PACKAGE_DIR/dist/$file"
done

if grep -R -nE 'from "(pg|jose)"|require\\("(pg|jose)"\\)' "$PACKAGE_DIR/dist"; then
  echo "Community Agent package unexpectedly imports a backend-only dependency." >&2
  exit 1
fi

cp "$ROOT/ops/systemd/psz-community-agent.service" "$PACKAGE_DIR/ops/systemd/"
cp "$ROOT/ops/systemd/community-agent.env.example" "$PACKAGE_DIR/ops/systemd/"
cp "$ROOT/ops/polkit/50-psz-community-agent.rules.example" "$PACKAGE_DIR/ops/polkit/"
cp "$ROOT/scripts/rotate-community-agent-credential.py" "$PACKAGE_DIR/ops/scripts/"
cp "$ROOT/scripts/enroll-community-agent.py" "$PACKAGE_DIR/ops/scripts/"
cp "$ROOT/scripts/test-community-agent-systemd-integration.sh" "$PACKAGE_DIR/ops/scripts/"
bash -n "$PACKAGE_DIR/ops/scripts/test-community-agent-systemd-integration.sh"
python3 -c 'import pathlib,sys; compile(pathlib.Path(sys.argv[1]).read_text(), sys.argv[1], "exec")' "$PACKAGE_DIR/ops/scripts/rotate-community-agent-credential.py"
chmod 0755 "$PACKAGE_DIR/ops/scripts/rotate-community-agent-credential.py" "$PACKAGE_DIR/ops/scripts/enroll-community-agent.py"
python3 -c 'import pathlib,sys; compile(pathlib.Path(sys.argv[1]).read_text(), sys.argv[1], "exec")' "$PACKAGE_DIR/ops/scripts/enroll-community-agent.py"
cp "$ROOT/docs/architecture/062-community-agent-daemon-entrypoint.md" "$PACKAGE_DIR/README.md"
cp "$ROOT/docs/architecture/064-community-agent-host-credential-handoff.md" "$PACKAGE_DIR/CREDENTIAL-HANDOFF.md"
python3 "$ROOT/scripts/test-community-agent-credential-handoff.py"

VERSION="$(node -e 'const fs=require("node:fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).version)' "$ROOT/package.json")"
cat > "$PACKAGE_DIR/package.json" <<'JSON'
{
  "name": "psz-community-agent",
  "private": true,
  "type": "module"
}
JSON

ARCHIVE="$ARTIFACT_DIR/psz-community-agent-$VERSION.tar.gz"
tar -C "$WORK_DIR" -czf "$ARCHIVE" psz-community-agent
tar -tzf "$ARCHIVE" >/dev/null
(
  cd "$ARTIFACT_DIR"
  sha256sum "$(basename "$ARCHIVE")" > "$(basename "$ARCHIVE").sha256"
  sha256sum --check "$(basename "$ARCHIVE").sha256"
)

echo "Created $ARCHIVE"
