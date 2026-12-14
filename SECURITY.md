# Security Policy

This repository is prepared for public publication. Do not commit runtime secrets,
local operational data, or internal prompt and working materials.

## Publicly Tracked Files

These files are safe to commit and publish:

- `docs/requirements.md` — Product requirements
- `docs/architecture.md` — System architecture
- `config/ops-config.example.json` — Operations config template
- `config/weekly-meetup-embed.template.json` — Weekly announcement embed template
- `.env.example` — Environment variable template (development)
- `production.env.example` — Environment variable template (production)

## Keep Private (Never Commit)

These files must never be committed. They are ignored by `.gitignore`:

- `.env` and any environment-specific variants (`.env.*`)
- Local databases such as `*.sqlite`, `*.sqlite-*`, `*.db`, `*.db-*`
- Discord server-specific runtime config: `config/ops-config.json`
- Internal decision logs: `docs/*_decisions.md`
- Local documentation: `docs/local/`
- Private agent assets under `.agents/`
- Temporary and trace artifacts under `.tmp/`
- IDE/agent folders: `.claude/`

## Before Publishing

1. Confirm `git status --ignored` does not show secrets staged for commit.
2. Confirm tracked private files have been removed from the Git index.
3. Rotate any secret that may already have been committed before publication.

## Reporting

If you discover a security issue in the published repository, report it privately
to the repository owner instead of opening a public issue with exploit details.
