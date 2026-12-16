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

The script writes the manifest path to stdout.

Host execution is possible only when the host has compatible `sqlite3`, `tar`, `gzip`, `sha256sum`.

## Restore Procedure

1. Stop the bot container: `docker compose down`
2. Extract the backup archive to a temporary location
3. Restore SQLite: `sqlite3 /data/vrc-ai-bot/bot.sqlite ".restore '/path/to/backup/bot.sqlite'"`
4. Restore config: `tar -xzf /path/to/backup/config.tar.gz -C /data/vrc-ai-bot/`
5. Ensure `.env` exists at `/data/vrc-ai-bot/.env` (recreate from `production.env.example` + secrets)
6. Start the bot: `docker compose up -d`
