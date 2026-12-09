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
case "$VERSION" in
  clap-dsp-v1-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]) ;;
  *)
    echo "ERROR: invalid version tag format: $VERSION" >&2
    exit 1
    ;;
esac
if [ ! -d "$LOCAL_ROOT/$VERSION" ]; then
  echo "ERROR: bundle directory $LOCAL_ROOT/$VERSION missing" >&2
  exit 1
fi

echo "Syncing acoustic index [$VERSION] -> $REMOTE_HOST:~/$REMOTE_ROOT/ ..."
ssh "$REMOTE_HOST" "mkdir -p \"\$HOME/$REMOTE_ROOT/$VERSION\""
tar -C "$LOCAL_ROOT/$VERSION" -cf - manifest.json embeddings_fp16.bin audio_features.v1.sqlite \
  | ssh "$REMOTE_HOST" "tar -C \"\$HOME/$REMOTE_ROOT/$VERSION\" -xf -"

# Atomic pointer switch on remote + space-safe prune of older bundles (Audit #R13)
ssh "$REMOTE_HOST" "
set -euo pipefail
ROOT=\"\$HOME/$REMOTE_ROOT\"
ACTIVE_VER='$VERSION'
TMP=\"\$ROOT/.current.\$\$.json\"
printf '{\"version\":\"%s\",\"dir\":\"%s\",\"syncedAt\":%s}\n' \"\$ACTIVE_VER\" \"\$ACTIVE_VER\" \"\$(date +%s)000\" > \"\$TMP\"
mv -f \"\$TMP\" \"\$ROOT/current.json\"
# Prune older clap-dsp-v1-* directories safely (cd into \$ROOT so spaces in Application Support never word-split)
cd \"\$ROOT\"
kept=0
ls -1dt -- clap-dsp-v1-* 2>/dev/null | while IFS= read -r name; do
  case \"\$name\" in
    clap-dsp-v1-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9])
      if [ ! -d \"\$ROOT/\$name\" ]; then
        continue
      fi
      kept=\$((kept + 1))
      if [ \"\$kept\" -le 3 ] || [ \"\$name\" = \"\$ACTIVE_VER\" ]; then
        continue
      fi
      rm -rf -- \"\$ROOT/\$name\"
      ;;
  esac
done
ls -lh \"\$ROOT/\$ACTIVE_VER\"
cat \"\$ROOT/current.json\"
"
echo "SYNC_OK: $VERSION -> $REMOTE_HOST"
