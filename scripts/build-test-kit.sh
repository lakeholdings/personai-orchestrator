#!/usr/bin/env bash
# Builds person.ai-test-server-win-x64.zip: the orchestrator with its production dependencies,
# the official Node.js 22 for Windows (checked against nodejs.org's SHA-256), and the test-kit
# launchers. Usage: scripts/build-test-kit.sh <out-dir>
set -euo pipefail
OUT="${1:?out dir}"
NODE_VER="${NODE_VER:-v22.24.0}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
KIT="$WORK/person.ai-test-server"
mkdir -p "$KIT/node" "$KIT/server" "$OUT"

(cd "$ROOT" && npm run -s build)
cp "$ROOT/package.json" "$ROOT/package-lock.json" "$KIT/server/"
cp -r "$ROOT/dist" "$KIT/server/dist"
(cd "$KIT/server" && npm ci -s --omit=dev --ignore-scripts)

curl -fsSL -o "$WORK/node.zip" "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-win-x64.zip"
want="$(curl -fsSL "https://nodejs.org/dist/$NODE_VER/SHASUMS256.txt" | awk -v f="node-$NODE_VER-win-x64.zip" '$2==f{print $1}')"
echo "$want  $WORK/node.zip" | sha256sum -c -
python3 -I -c "import sys,zipfile,shutil; z=zipfile.ZipFile(sys.argv[1]); d=sys.argv[2]; n=sys.argv[3]
for f in ('node.exe','LICENSE'):
    with z.open(n+'/'+f) as s, open(d+'/'+f,'wb') as t: shutil.copyfileobj(s,t)" "$WORK/node.zip" "$KIT/node" "node-$NODE_VER-win-x64"

for f in "$ROOT"/test-kit/*; do sed 's/\r\{0,1\}$/\r/' "$f" > "$KIT/$(basename "$f")"; done
(cd "$WORK" && python3 -I -c "import shutil,sys; shutil.make_archive(sys.argv[1], 'zip', '.', 'person.ai-test-server')" "$OUT/person.ai-test-server-win-x64")
echo "$OUT/person.ai-test-server-win-x64.zip"
