CREATE TABLE governance_drafts (
  guild_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  scope TEXT NOT NULL CHECK (scope = 'private-draft'),
  expires_at_ms INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, draft_id)
) STRICT;

CREATE TABLE governance_approvals (
  guild_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  event_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  approved_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, draft_id, version),
  UNIQUE (guild_id, event_id)
) STRICT;

CREATE TABLE governance_posts (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  case_id TEXT,
  recorded_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, user_id, event_id)
) STRICT;

CREATE TABLE governance_incidents (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL UNIQUE,
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  reversed INTEGER NOT NULL DEFAULT 0 CHECK (reversed IN (0, 1)),
  reversed_by TEXT,
  reversed_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL,
  UNIQUE (guild_id, user_id, event_id),
  CHECK (
    (reversed = 0 AND reversed_by IS NULL AND reversed_at_ms IS NULL)
    OR (reversed = 1 AND reversed_by IS NOT NULL AND reversed_at_ms IS NOT NULL)
  )
) STRICT;

CREATE INDEX governance_incidents_subject
  ON governance_incidents (guild_id, user_id, reversed);

CREATE INDEX governance_incidents_guild
  ON governance_incidents (guild_id, seq DESC);
