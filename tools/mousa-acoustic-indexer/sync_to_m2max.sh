#!/usr/bin/env bash
set -euo pipefail

LOCAL_ROOT="${1:-$HOME/Library/Application Support/Mousa/data/recommendations-index}"
REMOTE_HOST="${2:-m2max}"
REMOTE_ROOT="Library/Application Support/Mousa/data/recommendations-index"

if [ ! -f "$LOCAL_ROOT/current.json" ]; then
  echo "ERROR: $LOCAL_ROOT/current.json not found" >&2
  exit 1
fi

VERSION=$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d["dir"])' "$LOCAL_ROOT/current.json")
if [ -z "$VERSION" ] || [ ! -d "$LOCAL_ROOT/$VERSION" ]; then
  echo "ERROR: bundle directory $LOCAL_ROOT/$VERSION missing" >&2
  exit 1
fi

echo "Syncing acoustic index [$VERSION] -> $REMOTE_HOST:~/$REMOTE_ROOT/ ..."
ssh "$REMOTE_HOST" "mkdir -p \"\$HOME/$REMOTE_ROOT/$VERSION\""
tar -C "$LOCAL_ROOT/$VERSION" -cf - manifest.json embeddings_fp16.bin audio_features.v1.sqlite \
  | ssh "$REMOTE_HOST" "tar -C \"\$HOME/$REMOTE_ROOT/$VERSION\" -xf -"

# Atomic pointer switch on remote
ssh "$REMOTE_HOST" "
set -euo pipefail
ROOT=\"\$HOME/$REMOTE_ROOT\"
TMP=\"\$ROOT/.current.\$\$.json\"
printf '{\"version\":\"%s\",\"dir\":\"%s\",\"syncedAt\":%s}\n' '$VERSION' '$VERSION' \"\$(date +%s)000\" > \"\$TMP\"
mv -f \"\$TMP\" \"\$ROOT/current.json\"
ls -lh \"\$ROOT/$VERSION\"
cat \"\$ROOT/current.json\"
"
echo "SYNC_OK: $VERSION -> $REMOTE_HOST"
