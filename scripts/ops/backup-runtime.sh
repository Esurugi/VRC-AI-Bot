#!/usr/bin/env bash
set -euo pipefail

# Backup runtime data (SQLite + config) from within the production container
# Usage: docker compose exec bot bash scripts/ops/backup-runtime.sh

BACKUP_ROOT="${BACKUP_ROOT:-/data/backups}"
BOT_DB_PATH="${BOT_DB_PATH:-/data/vrc-ai-bot/bot.sqlite}"
CONFIG_DIR="${BOT_CONFIG_DIR:-/data/vrc-ai-bot/config}"

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
backup_dir="${BACKUP_ROOT%/}/vrc-ai-bot-${timestamp}"
manifest_path="${backup_dir}/manifest.json"

mkdir -p "${backup_dir}"

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

sha256_or_empty() {
  if [ -f "$1" ]; then
    sha256sum "$1" | awk '{print $1}'
  fi
}

# Keep the revocation journal with the source. Pause maintenance activity
# when taking a recovery point across multiple SQLite files.
revocation_source="${BOT_DB_PATH}.revocations.sqlite"
revocation_backup=""
revocation_status="absent"
revocation_sha256=""
if [ -e "${revocation_source}" ] || [ -L "${revocation_source}" ]; then
  test -f "${revocation_source}" && test ! -L "${revocation_source}" || exit 1
  revocation_backup="${backup_dir}/bot.sqlite.revocations.sqlite"
  sqlite3 -readonly "${revocation_source}" ".backup '${revocation_backup}'"
  sqlite3 -readonly "${revocation_backup}" 'SELECT guild_id,draft_id,version FROM pending_revocations LIMIT 0;'
  revocation_status="ok"
  revocation_sha256="$(sha256_or_empty "${revocation_backup}")"
fi

# SQLite backup using .backup command (online, consistent)
db_backup=""
db_status="missing"
db_sha256=""
if [ -f "${BOT_DB_PATH}" ]; then
  db_backup="${backup_dir}/bot.sqlite"
  sqlite3 "${BOT_DB_PATH}" ".backup '${db_backup}'"
  db_status="ok"
  db_sha256="$(sha256_or_empty "${db_backup}")"
fi

# Config directory backup
config_archive=""
config_status="missing"
config_sha256=""
if [ -d "${CONFIG_DIR}" ]; then
  config_archive="${backup_dir}/config.tar.gz"
  tar -C "$(dirname "${CONFIG_DIR}")" -czf "${config_archive}" "$(basename "${CONFIG_DIR}")"
  config_status="ok"
  config_sha256="$(sha256_or_empty "${config_archive}")"
fi

# Manifest
cat > "${manifest_path}" <<EOF
{
  "manifest_version": 1,
  "created_at_utc": "$(json_escape "${timestamp}")",
  "recovery_unit": "sqlite_db_config",
  "backup_dir": "$(json_escape "${backup_dir}")",
  "sqlite": {
    "source": "$(json_escape "${BOT_DB_PATH}")",
    "artifact": "$(json_escape "${db_backup}")",
    "status": "$(json_escape "${db_status}")",
    "sha256": "$(json_escape "${db_sha256}")",
    "method": "sqlite online backup via .backup"
  },
  "pending_revocations": {
    "artifact": "$(json_escape "${revocation_backup}")",
    "status": "$(json_escape "${revocation_status}")",
    "sha256": "$(json_escape "${revocation_sha256}")"
  },
  "config": {
    "source": "$(json_escape "${CONFIG_DIR}")",
    "artifact": "$(json_escape "${config_archive}")",
    "status": "$(json_escape "${config_status}")",
    "sha256": "$(json_escape "${config_sha256}")"
  }
}
EOF

printf '%s\n' "${manifest_path}"
