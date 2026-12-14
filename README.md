# VRC-AI-Bot v2

Discord bot for **VRChat-AI集会** (VRChat AI Community) — weekly meetup automation, LT (Lightning Talk) management, announcements, and the "ティラピコ" chat persona.

## Phase 1 Scope (This Repository)

- ✅ Clean repository setup with strict TypeScript
- ✅ Single initial SQLite migration (`migrations/001_initial_v2.sql`)
- ✅ Shared kernel: `Result<T,E>`, `Clock`, branded IDs, JST time utilities
- ✅ Extension ports for Phase 2/3: Knowledge, QA, Chat Persona, Governance
- ✅ Platform adapters: SQLite (WAL, migrations, transactions), Discord.js gateway, Safe message splitter, OpenRouter client with rate/budget guard
- ✅ Core Operations **contracts only** (types & ports): Domain types, `OpsRepository`, `DiscordOpsPort`
- ✅ Platform layer unit tests

**Not in Phase 1:** Core Operations implementation (Wave 2), Chat Persona implementation (Phase 2/3), Knowledge/QA/Governance implementations.

## Architecture

```
src/
├── shared/           # Zero deps: types, time-jst, Result, branded IDs
├── core/ops/         # Domain types & ports ONLY (impl in Wave 2)
│   ├── domain/       # Types, interfaces (imports: shared only)
│   └── ports/        # Repository & Discord ports (imports: shared, domain)
├── platform/         # External system adapters
│   ├── storage/      # better-sqlite3, migrations, transactions
│   ├── discord/      # Discord.js gateway, safe message splitter
│   └── llm/          # OpenRouter client, rate/budget guard
└── main.ts           # Composition root
```

**Dependency direction:** `shared` → `core/ops` → `platform` → `main`. Zero cycles.

## Quick Start

### Prerequisites

- Node.js 24.x
- pnpm 10.x
- Discord Bot Token & Application ID

### Development

```bash
# Install dependencies
pnpm install

# Copy and edit environment
cp .env.example .env
# Edit .env with your values

# Type-check
pnpm typecheck

# Run tests
pnpm test

# Build
pnpm build

# Development run (with tsx)
pnpm dev

# Production run (compiled)
pnpm start

# Print Discord invite URL
pnpm discord:invite
```

### Docker (OCI Always Free compatible)

```bash
# Build image
docker build -t vrc-ai-bot:local .

# Run with compose (development)
docker compose up

# Production: uses compose.yaml with mounted /data volumes
# 1. Prepare data dirs on host (run once):
sudo ./scripts/ops/prepare-data-dirs.sh

# 2. Create production env from template:
cp production.env.example /data/vrc-ai-bot/.env
# Edit /data/vrc-ai-bot/.env

# 3. Run production container:
docker compose -f compose.yaml up -d
```

## Configuration

### Required Environment Variables

| Variable | Description |
|----------|-------------|
| `DISCORD_BOT_TOKEN` | Bot token from Discord Developer Portal |
| `DISCORD_APPLICATION_ID` | Application ID |
| `DISCORD_GUILD_ID` | Target guild (server) ID |
| `BOT_DB_PATH` | SQLite database file path |
| `BOT_OPS_CONFIG_PATH` | Operations config JSON path |

### Optional Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `BOT_LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |
| `OPENROUTER_API_KEY` | — | Enables chat persona module |
| `OPENROUTER_FREE_MODEL` | — | Must be `:free` tagged model (e.g., `meta-llama/llama-3.1-8b-instruct:free`) |
| `OPENROUTER_RPM_LIMIT` | `20` | Requests per minute |
| `OPENROUTER_RPD_LIMIT` | `50` | Requests per day (JST) |
| `BACKUP_ROOT` | `./backups` | Backup directory root |

### Operations Config (`BOT_OPS_CONFIG_PATH`)

See `config/ops-config.example.json` for structure. Includes:
- Guild ID, channel IDs for announcements & LT panel
- Operator role IDs
- Timezone, announcement weekday/time, event time
- First event date, skip dates, max LT slots
- Embed template path, VRC Group URL, VRC Calendar Form URL

## Documentation

- [`docs/requirements.md`](docs/requirements.md) — Product requirements
- [`docs/architecture.md`](docs/architecture.md) — System architecture details

## Testing

```bash
# Run all tests
pnpm test

# Type-check only
pnpm typecheck

# Both
pnpm check
```

Platform layer tests cover:
- Safe message splitter (code fences, emoji surrogate pairs, punctuation, URLs, mentions)
- OpenRouter budget guard (per-minute, per-day JST, SQLite persistence, model validation)

## License

MIT
