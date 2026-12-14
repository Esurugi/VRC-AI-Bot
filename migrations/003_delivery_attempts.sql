-- Single guild per database. No TTL: even a crash after dispatch must not unlock a retry.
CREATE TABLE delivery_attempts (
    event_key TEXT NOT NULL CHECK (event_key IN ('weekly_announcement','opening_notice')),
    occurrence_date TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','unknown','sent')),
    attempted_at TEXT NOT NULL,
    PRIMARY KEY (event_key, occurrence_date)
);
