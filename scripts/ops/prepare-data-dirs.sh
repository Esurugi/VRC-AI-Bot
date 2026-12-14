#!/usr/bin/env sh
set -eu

# Host preflight: create production /data directories with correct ownership
# Run once before first production start:
#   sudo RUNTIME_UID=1000 RUNTIME_GID=1000 sh scripts/ops/prepare-data-dirs.sh

RUNTIME_UID="${RUNTIME_UID:-1000}"
RUNTIME_GID="${RUNTIME_GID:-1000}"

for dir in \
  /data/vrc-ai-bot \
  /data/vrc-ai-bot/config \
  /data/backups
do
  mkdir -p "${dir}"
done

chown -R "${RUNTIME_UID}:${RUNTIME_GID}" \
  /data/vrc-ai-bot \
  /data/backups

echo "Created directories with UID=${RUNTIME_UID} GID=${RUNTIME_GID}"
