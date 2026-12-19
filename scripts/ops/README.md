# Production Ops Scripts

Run scripts with `sh scripts/ops/...`; the execute bit is not part of the contract.

## Prepare Data Directories

`prepare-data-dirs.sh` is a host preflight script. It creates the production `/data` directories and sets ownership for the runtime user, so it usually needs `sudo`.

Check the container runtime UID/GID:

```sh
docker compose run --rm --entrypoint id bot
```

Run the preflight with the UID/GID reported for the runtime user:

```sh
sudo RUNTIME_UID=1000 RUNTIME_GID=1000 sh scripts/ops/prepare-data-dirs.sh
```

## Backup Runtime Data

Run `backup-runtime.sh` inside the production container so it uses the same paths, mounted volumes, and packaged tools as the bot runtime:

```sh
docker compose exec bot bash scripts/ops/backup-runtime.sh
```

The script writes the manifest path to stdout. Pause maintenance interactions for the entire backup. The database, pending revocations and configuration must be restored together. The script records the revocation journal in `pending_revocations` when present. SQLite backs up each file separately, so use a quiescent copy for recovery.

Host execution is possible only when the host has compatible `sqlite3`, `tar`, `gzip`, `sha256sum`.

## Restore Procedure

1. Stop the bot container: `docker compose down`
2. Extract the backup archive to a temporary location
3. Restore SQLite: `sqlite3 /data/vrc-ai-bot/bot.sqlite ".restore '/path/to/backup/bot.sqlite'"`
4. Check the artifact hashes. When `pending_revocations.status` is `ok`, restore that SQLite artifact alongside the source at `BOT_DB_PATH` plus `.revocations.sqlite` before starting the bot. If its state is unclear, keep approvals offline and reconcile all pending versions. Restoring an older database alone can revive a revoked draft. Keep the private receiver inbox and its receipt history intact.
5. Restore config: `tar -xzf /path/to/backup/config.tar.gz -C /data/vrc-ai-bot/`
6. Ensure `.env` exists at `/data/vrc-ai-bot/.env` (recreate from `production.env.example` + secrets)
7. Start the bot: `docker compose up -d`
