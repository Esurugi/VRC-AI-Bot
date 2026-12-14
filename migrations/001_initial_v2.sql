-- VRC-AI-Bot v2 Initial Schema
-- Single initial migration replacing 001-019 legacy migrations

-- Schema migrations tracking table
CREATE TABLE schema_migrations (
    filename TEXT PRIMARY KEY,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
);

-- Weekly meetup occurrences (JST Monday dates)
-- One row per weekly meeting occurrence; skip dates are explicit rows with is_skipped=1
CREATE TABLE meetup_occurrences (
    event_date TEXT PRIMARY KEY,                    -- YYYY-MM-DD in JST (Monday)
    meetup_number INTEGER NOT NULL,                 -- Sequential number from firstEventDate
    title_override TEXT,                            -- Optional title override
    note_override TEXT,                             -- Optional note override
    is_skipped INTEGER NOT NULL DEFAULT 0 CHECK (is_skipped IN (0, 1)),
    updated_at TEXT NOT NULL                        -- ISO8601 UTC
);

-- LT Tickets (PRIVATE area: application content & internal notes)
-- Sensitive fields: private_notes, draft_*, ticket_channel_id
CREATE TABLE lt_tickets (
    ticket_id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    ticket_channel_id TEXT NOT NULL UNIQUE,         -- Discord private channel ID
    applicant_user_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'proposed', 'confirmed', 'closed', 'archived')),
    private_notes TEXT NOT NULL DEFAULT '',         -- Internal operator notes (never public)
    draft_title TEXT NOT NULL DEFAULT '',
    draft_speaker_name TEXT NOT NULL DEFAULT '',
    draft_summary TEXT NOT NULL DEFAULT '',
    proposed_event_date TEXT,                       -- YYYY-MM-DD when proposed
    proposed_slot_index INTEGER,                    -- Slot index when proposed
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT,
    archived_at TEXT
);

-- LT Registrations (PUBLIC area only: fields safe for public export)
-- No private notes, no ticket_channel_id, no applicant_user_id
CREATE TABLE lt_registrations (
    registration_id TEXT PRIMARY KEY,
    ticket_id TEXT REFERENCES lt_tickets(ticket_id),
    guild_id TEXT NOT NULL,
    event_date TEXT NOT NULL,                       -- YYYY-MM-DD
    slot_index INTEGER NOT NULL CHECK (slot_index >= 1),
    public_speaker_name TEXT NOT NULL,
    public_title TEXT NOT NULL,
    public_summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('confirmed', 'cancelled')),
    confirmed_by_user_id TEXT NOT NULL,
    confirmed_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    cancelled_at TEXT,
    cancel_reason TEXT
);

-- Unique active slot per meetup (guild, event_date, slot_index)
CREATE UNIQUE INDEX uq_lt_registrations_active_slot
ON lt_registrations(guild_id, event_date, slot_index)
WHERE status = 'confirmed';

-- Unique active ticket (one confirmed registration per ticket)
CREATE UNIQUE INDEX uq_lt_registrations_active_ticket
ON lt_registrations(ticket_id)
WHERE ticket_id IS NOT NULL AND status = 'confirmed';

-- Scheduled deliveries for weekly announcement deduplication
-- Primary key prevents duplicate delivery for same event_key + occurrence_date
CREATE TABLE scheduled_deliveries (
    event_key TEXT NOT NULL,
    occurrence_date TEXT NOT NULL,                  -- YYYY-MM-DD
    channel_id TEXT NOT NULL,
    message_id TEXT,
    payload_hash TEXT NOT NULL,                     -- Hash of embed/content for idempotency
    delivered_at TEXT NOT NULL,                     -- ISO8601 UTC
    PRIMARY KEY (event_key, occurrence_date)
);

-- VRC Event Calendar submission tracking
CREATE TABLE vrc_calendar_submissions (
    event_date TEXT PRIMARY KEY,                    -- YYYY-MM-DD
    status TEXT NOT NULL CHECK (status IN ('unsubmitted', 'submitted')),
    content_hash TEXT NOT NULL,                     -- Hash of submitted content for change detection
    submitted_by_user_id TEXT,
    submitted_at TEXT,
    note TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);

-- Discord opening notice history
CREATE TABLE opening_notices (
    event_date TEXT PRIMARY KEY,                    -- YYYY-MM-DD
    channel_id TEXT NOT NULL,
    message_id TEXT,
    announced_by_user_id TEXT NOT NULL,
    announced_at TEXT NOT NULL,                     -- ISO8601 UTC
    extra_note TEXT NOT NULL DEFAULT ''
);

-- LLM Budget Usage (OpenRouter free tier tracking)
CREATE TABLE llm_budget_usage (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    requested_at TEXT NOT NULL,                     -- ISO8601 UTC
    jst_date TEXT NOT NULL,                         -- YYYY-MM-DD in JST
    outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'rate_limited', 'error'))
);

CREATE INDEX idx_llm_budget_usage_requested_at ON llm_budget_usage(requested_at);
CREATE INDEX idx_llm_budget_usage_jst_date ON llm_budget_usage(jst_date);
