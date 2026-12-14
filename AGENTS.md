# VRC-AI-Bot v2 Repository Conventions

This `AGENTS.md` defines the repository-level conventions for VRC-AI-Bot v2.

## Architecture Overview

VRC-AI-Bot v2 is a Discord bot for the "VRChat-AI集会" community with these pillars:

- **OpenRouter free models only**: All LLM calls use `:free` tagged models; paid models are rejected at config time.
- **Operations core runs independently**: Weekly meetup scheduling, LT management, announcements, and VRC calendar submission operate without any LLM dependency.
- **Chat module separated**: The "ティラピコ" chat persona is a standalone microservice-style module (Phase 2/3) with its own request/response contract, health status, and degradation modes.
- **Unidirectional dependencies**: `shared` → `core/ops` → `platform` → `main`. No cycles.

## Layer Boundaries

```
src/
├── shared/           # Zero external deps. Types, time-jst, Result, branded IDs
├── core/
│   └── ops/          # Domain types & ports ONLY (implementation in Wave 2)
│       ├── domain/   # Types, interfaces (imports: shared only)
│       └── ports/    # Repository & Discord ports (imports: shared, domain)
├── platform/         # Adapters for external systems
│   ├── storage/      # better-sqlite3, migrations, transactions
│   ├── discord/      # Discord.js gateway, safe message splitter
│   └── llm/          # OpenRouter client, rate/budget guard
└── main.ts           # Composition root (imports all above)
```

**Import rules:**
- `shared`: No external packages
- `core/ops/domain/*`: `shared` only (no `discord.js`, `better-sqlite3`, `platform/*`, `node:fs`)
- `core/ops/ports/*`: `shared` + `core/ops/domain/*` only
- `platform/*`: Can use external packages (`better-sqlite3`, `discord.js`, `fetch`, etc.)
- `main.ts`: Composes everything

## Coding Standards

- **File length**: 400–500 lines max per file
- **Strict TypeScript**: `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`
- **Module system**: `NodeNext` ESM
- **Zero circular dependencies**: Enforced by layer boundaries
- **Pure functions preferred**: Especially in `shared/time-jst.ts` and domain logic
- **Result<T, E>** for fallible operations instead of exceptions
- **Branded types** for IDs (`GuildId`, `ChannelId`, `UserId`, `TicketId`, `RegistrationId`, `IsoDate`)

## Commands

```bash
pnpm install          # Install dependencies
pnpm typecheck        # Type-check without emit
pnpm build            # Compile to dist/
pnpm test             # Run tests (test/**/*.test.ts)
pnpm check            # typecheck + test
pnpm dev              # Run with tsx (development)
pnpm start            # Run compiled dist/main.js
pnpm discord:invite   # Print Discord bot invite URL
```

## Testing

- Platform layer unit tests in `test/platform/*.test.ts`
- Use `node --import tsx --test` runner
- Test pure functions exhaustively; test adapters with fakes/mocks

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `DISCORD_BOT_TOKEN` | Yes | Bot token from Discord Developer Portal |
| `DISCORD_APPLICATION_ID` | Yes | Application ID |
| `DISCORD_GUILD_ID` | Yes | Target guild ID |
| `BOT_DB_PATH` | Yes | SQLite database path |
| `BOT_OPS_CONFIG_PATH` | Yes | Operations config JSON path |
| `BOT_LOG_LEVEL` | No | `debug` \| `info` \| `warn` \| `error` (default: `info`) |
| `OPENROUTER_API_KEY` | No | OpenRouter API key (enables chat module) |
| `OPENROUTER_FREE_MODEL` | No* | Must be `:free` tagged model (e.g., `meta-llama/llama-3.1-8b-instruct:free`) |
| `OPENROUTER_RPM_LIMIT` | No | Requests per minute (default: 20) |
| `OPENROUTER_RPD_LIMIT` | No | Requests per day JST (default: 50) |
| `BACKUP_ROOT` | No | Backup directory root (default: `./backups`) |

*Required if `OPENROUTER_API_KEY` is set.

## Discord Bot Persona

- **Name**: ティラピコ (Tirapiko)
- **Role**: Friendly secretary for VRChat-AI集会
- **Tone**: Friendly, calm, accurate — not overly familiar or childish
- **Language**: Natural Japanese accessible to newcomers
