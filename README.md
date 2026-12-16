# VRC-AI-Bot v2

Discord bot for **VRChat-AI集会** (VRChat AI Community) — weekly meetup automation, LT (Lightning Talk) management, announcements, and the "ティラピコ" chat persona.

## Phase 1 Scope (This Repository)

- ✅ Clean repository setup with strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`)
- ✅ SQLite migrations (`migrations/001_initial_v2.sql` 〜 `003_delivery_attempts.sql`) with SHA-256 checksum validation
- ✅ Shared kernel: `Result<T,E>`, `Clock`, branded IDs, JST time utilities
- ✅ Extension ports for Phase 2/3: Knowledge, QA, Chat Persona, Governance
- ✅ Platform adapters: SQLite (WAL, migrations, IMMEDIATE transactions), Discord.js gateway, Safe message splitter, OpenRouter `:free` client with rate/budget guard
- ✅ Core Operations implementation (LLM-independent): 2 minimal slash commands (`/open`, `/ops`), Japanese Ephemeral button/select/modal menus, LT ticket UX, weekly announcement automation, VRC calendar preparation with 1-click status toggle, 1-command Discord opening notice, public export boundary
- ✅ Isolated Discord test guild CLI tooling (`discord:doctor`, `discord:invite`, `discord:register-commands`, `discord:clear-commands`, `discord:reset-test-db`)

**Not in Phase 1:** Chat Persona implementation (Phase 3), Knowledge/QA/Governance implementations (Phase 2).

## Architecture

```
src/
├── shared/           # Zero deps: types, time-jst, Result, branded IDs
├── ports/            # Phase 2/3 extension port contracts
├── core/ops/         # Operations core (zero LLM / I/O deps)
│   ├── domain/       # Pure domain models & projections
│   ├── ports/        # Repository & Discord ports
│   └── services/     # LT ticket & publication services
├── platform/         # External system adapters
│   ├── storage/      # better-sqlite3, migrations, repositories
│   ├── discord/      # Discord.js gateway, interaction handler, command registry, invite CLI
│   └── llm/          # OpenRouter :free client, rate/budget guard (unreachable from main.ts)
├── app/              # Composition root helpers (config, container, lifecycle, doctor, reset-test-db)
└── main.ts           # Composition root
```

**Dependency direction:** `shared` → `core/ops` → `platform` → `app` / `main`. Zero cycles.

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

# Print Discord invite URL (pinned to DISCORD_GUILD_ID when set)
pnpm discord:invite

# Preflight check for isolated test guild (offline; add --check-discord for read-only API check)
pnpm discord:doctor -- --env .env.test

# Register / clear guild-scoped slash commands (never global)
pnpm discord:register-commands -- --dry-run --env .env.test
pnpm discord:register-commands -- --env .env.test
pnpm discord:clear-commands -- --env .env.test

# Reset isolated test SQLite DB safely (dry-run by default; pass --yes to execute)
pnpm discord:reset-test-db -- --env .env.test
pnpm discord:reset-test-db -- --yes --env .env.test
```

For full step-by-step instructions on testing Phase 1 in an isolated Discord server, see [`docs/local-discord-testing.md`](docs/local-discord-testing.md).

### Docker (OCI Always Free compatible)

```bash
# Build image
docker build -t vrc-ai-bot:local .

# Run with compose (development profile)
docker compose --profile dev up dev

# Production: uses compose.yaml with mounted /data volumes
# 1. Prepare data dirs on host (run once):
sudo sh scripts/ops/prepare-data-dirs.sh

# 2. Create production env & ops config from templates:
cp production.env.example /data/vrc-ai-bot/.env
cp config/ops-config.example.json /data/vrc-ai-bot/config/ops-config.json
# Edit /data/vrc-ai-bot/.env and /data/vrc-ai-bot/config/ops-config.json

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
| `BOT_TEST_CHANNEL_ID` | — | Dedicated channel ID for test-send buttons in `/ops` menu (must differ from production channels; hidden in production when unset) |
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
- [`docs/local-discord-testing.md`](docs/local-discord-testing.md) — Isolated Discord guild testing guide & checklist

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
