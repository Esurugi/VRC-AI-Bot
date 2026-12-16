CREATE TABLE chat_search_reservations (
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  topic_key TEXT NOT NULL,
  trigger_mode TEXT NOT NULL CHECK (trigger_mode IN ('mention', 'non_mention')),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'sent', 'uncertain', 'cancelled')),
  sent_message_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, channel_id, source_message_id, version)
);

CREATE INDEX idx_chat_search_res_topic_state
  ON chat_search_reservations(guild_id, scope_id, topic_key, trigger_mode, state);

CREATE TABLE chat_search_topic_cooldowns (
  guild_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  topic_key TEXT NOT NULL,
  cooldown_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, scope_id, topic_key)
);

CREATE TABLE chat_search_daily_usage (
  jst_date TEXT PRIMARY KEY,
  non_mention_count INTEGER NOT NULL CHECK (non_mention_count >= 0),
  updated_at INTEGER NOT NULL
);

CREATE TABLE jev_monthly_budget (
  jst_month TEXT PRIMARY KEY,
  spent_usd REAL NOT NULL CHECK (spent_usd >= 0),
  circuit_open INTEGER NOT NULL DEFAULT 0 CHECK (circuit_open IN (0, 1)),
  updated_at INTEGER NOT NULL
);
