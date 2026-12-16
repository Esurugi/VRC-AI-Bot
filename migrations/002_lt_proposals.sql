-- One current public candidate per ticket. Never backfill from private drafts.
CREATE TABLE lt_proposals (
  ticket_id TEXT PRIMARY KEY NOT NULL REFERENCES lt_tickets(ticket_id),
  version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740991),
  event_date TEXT NOT NULL,
  slot_index INTEGER NOT NULL CHECK(slot_index > 0),
  public_title TEXT NOT NULL CHECK(length(trim(public_title)) > 0),
  public_speaker_name TEXT NOT NULL CHECK(length(trim(public_speaker_name)) > 0),
  public_summary TEXT NOT NULL,
  operator_user_id TEXT NOT NULL,
  proposed_at TEXT NOT NULL
);
