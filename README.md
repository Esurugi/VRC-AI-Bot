# VRC-AI-Bot v2

[Phase 3 の会話と再起動の要求](docs/phase3-requirements.md) · [隔離試験・本番移行・切り戻し](docs/phase3-operations.md)

`pnpm start` と既定の Compose は運営専用です。雑談を含む起動は従来の設定形式を使い、`pnpm start:phase2` で行います。Discord に接続せず試すには `node --import tsx scripts/ops/rehearse-chat.mjs` を実行してください。

Discord bot for **VRChat-AI集会** (VRChat AI Community) — weekly meetup automation, LT (Lightning Talk) management, announcements, knowledge archive, Q&A workflow routing, and governance controls.

## Current Scope (Phase 1 + Phase 2 Implemented)

- ✅ Strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) with AST boundary tests and 500-line/file source budget enforcement
- ✅ SQLite migrations (`migrations/001_initial_v2.sql` 〜 `008_chat_search_publish.sql`) with SHA-256 checksum validation
- ✅ Shared kernel: `Result<T,E>`, `Clock`, branded IDs, JST time utilities
- ✅ Operations Core (LLM-independent): `/open` & `/ops` slash commands, Japanese Ephemeral menus, LT ticket UX, weekly announcement automation, VRC calendar preparation, 1-command Discord opening notice, public export boundary
- ✅ Phase 2 Knowledge (`src/app/phase2-knowledge.ts`, `migrations/006_phase2_knowledge.sql`, `src/platform/network/public-knowledge-transport.ts`): verified HTTPS public retrieval with socket IP pinning & full IPv4/IPv6 SSRF protection, SQLite FTS5 trigram indexing, guild/effective-permission visibility isolation before `LIMIT`
- ✅ Phase 2 v2 Non-Mention Fast Chat Search (`src/core/qa/*`, `src/platform/decision/*`, `src/platform/search/*`, `src/app/phase2-questions.ts`, `migrations/008_chat_search_publish.sql`): unified 1-hop fast search (non-mention distance B + mention fallback), RustXNG (`SearchProvider` MVP) + TypeSafe Jev (`TYPESAFE_*`) / OpenRouter `:free` DecisionPort, SSRF-hardened `PublicEvidenceReader`, Pre-Publish Freshness Check & atomic SQLite reservation/cooldown/daily-cap/monthly-budget, Tirapiko Tone B final answer generation (no artificial `maxTokens` cap). Legacy `/workflow-switch` and dedicated research mode removed.
- ✅ Phase 2 Governance (`src/core/governance/governance.ts`, `migrations/007_phase2_governance.sql`, `src/platform/storage/repositories/sqlite-governance-store.ts`, `src/platform/discord/phase2-governance-ui.ts`): SQLite-persistent private draft registration/approvals, staged violation tracking (`governance.post`), Ephemeral Japanese review/undo UI (no shell/git/PR/unapproved outbound capabilities)
- ✅ Phase 2 Budget & Retry Ledger (`migrations/004_llm_request_reservations.sql`, `migrations/005_retry_ledger.sql`, `src/platform/llm/request-budget.ts`, `src/platform/retry-ledger.ts`): shared SQLite atomic OpenRouter `:free` reservation budget wired into Phase 2 runtime, plus durable retry ledger primitive for ambiguous delivery protection
- ✅ Unified Phase 2 settings parser (`src/platform/phase2-settings.ts`): single zod validation across startup, `discord:doctor`, and `discord:register-commands` (unset = Phase 1 default compatibility)
- ✅ Isolated Discord test guild CLI tooling (`discord:doctor`, `discord:invite`, `discord:register-commands`, `discord:clear-commands`, `discord:reset-test-db`)

**Remaining for Phase 3:** Standalone "ティラピコ" chat persona module (`src/ports/chat-persona.ts`).

## Architecture

```
src/
├── shared/                # Zero deps: types, time-jst, Result, branded IDs
├── ports/                 # Extension port contracts (Chat Persona, etc.)
├── core/
│   ├── ops/               # Operations core (zero LLM / I/O deps)
│   │   ├── domain/        # Pure domain models & projections
│   │   ├── ports/         # Repository & Discord ports
│   │   └── services/      # LT ticket & publication services
│   └── governance/        # Governance domain logic (zero external deps, GovernanceStore port)
├── platform/              # External system adapters (never imports app/ or main.ts)
│   ├── phase2-settings.ts # Single zod parser for Phase 2 opt-in settings
│   ├── retry-ledger.ts    # Durable SQLite retry ledger (migration 005)
│   ├── storage/           # better-sqlite3, migrations (001-008), repositories (ops, publication, governance, chat-publish)
│   ├── decision/          # DecisionPort adapters (Jev /v1/systemone, OpenRouter :free test adapter)
│   ├── search/            # SearchProvider MVP (RustXNG) & SSRF-hardened PublicEvidenceReader
│   ├── network/           # SSRF-hardened public HTTPS knowledge transport
│   ├── discord/           # Discord.js gateway, ops & Phase 2 Ephemeral UI, command registry, safe splitter
│   └── llm/               # OpenRouter :free client, shared SQLite atomic request budget (unreachable from main.ts)
├── app/                   # Composition root helpers (config, container, lifecycle, doctor, reset-test-db, phase2-*)
├── main.ts                # Phase 1 Ops Core composition root (statically verified zero platform/llm reachability)
└── phase2-main.ts         # Phase 2 integrated composition root (single Gateway + shared SQLite budget)
```

**Dependency direction:** `shared` → `core/*` → `platform` → `app` / `main.ts` & `phase2-main.ts`. Zero cycles.

## Quick Start

### Prerequisites

- Node.js 24.x
- pnpm 10.x
- Discord Bot Token & Application ID

### Development & Verification

```bash
# Install dependencies (reproducible lockfile)
pnpm install --frozen-lockfile

# Type-check, build, and run full test suite
pnpm typecheck
pnpm build
pnpm test

# Phase 1 Ops Core run (default: Guilds intent only, zero LLM dependency)
pnpm dev -- --env .env.test
pnpm start

# Phase 2 Integrated run (opt-in via BOT_PHASE2_CONFIG_PATH; falls back to Phase 1 compat if unset)
pnpm dev:phase2 -- --env .env.test
pnpm start:phase2

# Print Discord invite URL (pinned to DISCORD_GUILD_ID when set)
pnpm discord:invite -- --env .env.test

# Preflight check (offline by default; add --check-discord for read-only API check)
pnpm discord:doctor -- --env .env.test

# Register / clear guild-scoped slash commands (never global)
# Both Phase 1 and Phase 2 v2 register strictly /open and /ops (no /workflow-switch)
pnpm discord:register-commands -- --dry-run --env .env.test
pnpm discord:register-commands -- --env .env.test
pnpm discord:clear-commands -- --env .env.test

# Reset isolated test SQLite DB safely (dry-run by default; pass --yes to execute)
pnpm discord:reset-test-db -- --env .env.test
pnpm discord:reset-test-db -- --yes --env .env.test
```

For step-by-step isolated Discord server testing (both Phase 1 default and Phase 2 opt-in), see [`docs/local-discord-testing.md`](docs/local-discord-testing.md).

### Docker (OCI Always Free compatible)

```bash
docker build -t vrc-ai-bot:local .
docker compose --profile dev up dev

# Production (mounted /data volumes)
sudo sh scripts/ops/prepare-data-dirs.sh
cp production.env.example /data/vrc-ai-bot/.env
cp config/ops-config.example.json /data/vrc-ai-bot/config/ops-config.json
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
| `BOT_OPS_CONFIG_PATH` | Operations config JSON path (`config/ops-config.example.json`) |

### Optional Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `BOT_PHASE2_CONFIG_PATH` | — | Phase 2 opt-in JSON path (`config/phase2-config.example.json`). Unset keeps Phase 1 default mode (`Guilds` intent only, `/open` & `/ops` only). Invalid config disables Phase 2 safely with reason. |
| `BOT_TEST_CHANNEL_ID` | — | Dedicated channel ID for test-send buttons in `/ops` menu (must differ from production channels; hidden when unset) |
| `BOT_LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |
| `OPENROUTER_API_KEY` | — | OpenRouter API key for Phase 2 free-model Q&A (ops core runs without it) |
| `OPENROUTER_FREE_MODEL` | — | Must be `:free` tagged or `openrouter/free` (paid models rejected) |
| `OPENROUTER_RPM_LIMIT` | `20` | Requests per minute |
| `OPENROUTER_RPD_LIMIT` | `50` | Requests per day (JST, persisted in SQLite `llm_request_reservations`) |
| `BACKUP_ROOT` | `./backups` | Backup directory root |

## Documentation

- [`docs/requirements.md`](docs/requirements.md) — Product requirements (USDM)
- [`docs/architecture.md`](docs/architecture.md) — System architecture, boundaries, and migrations `001`–`008`
- [`docs/local-discord-testing.md`](docs/local-discord-testing.md) — Isolated Discord guild testing guide & checklist (Phase 1 & Phase 2)

## License

MIT
