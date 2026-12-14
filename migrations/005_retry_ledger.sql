CREATE TABLE retry_ledger (
  job TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  target TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','sending','scheduled','manual','unknown','sent','permanent')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  token TEXT,
  due INTEGER,
  PRIMARY KEY (job, generation, target),
  CHECK ((state = 'sending') = (token IS NOT NULL)),
  CHECK ((state IN ('scheduled','sending')) = (due IS NOT NULL))
) STRICT;
CREATE INDEX retry_ledger_due ON retry_ledger(state, due);
