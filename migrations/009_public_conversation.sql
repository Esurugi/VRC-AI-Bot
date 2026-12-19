-- Public observations are not an inbox. No text, user ID or prompt is retained here.
CREATE TABLE chat_public_observations (
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    parent_id TEXT,
    message_id TEXT NOT NULL,
    observed_at INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    PRIMARY KEY (guild_id, channel_id, message_id)
);
CREATE INDEX chat_observation_age ON chat_public_observations (observed_at);
