-- Count a request at reservation time, even when transport later fails.
CREATE TABLE llm_request_reservations (
    id INTEGER PRIMARY KEY,
    requested_at TEXT NOT NULL,
    jst_date TEXT NOT NULL,
    model TEXT NOT NULL
);
CREATE INDEX idx_llm_request_reservations_at ON llm_request_reservations(requested_at);
CREATE INDEX idx_llm_request_reservations_day ON llm_request_reservations(jst_date);
