-- Existing ID-only approvals remain records. They never enter the receiver inbox.
ALTER TABLE governance_drafts ADD COLUMN body TEXT CHECK(body IS NULL OR length(body) BETWEEN 1 AND 1200);
ALTER TABLE governance_approvals ADD COLUMN body TEXT CHECK(body IS NULL OR length(body) BETWEEN 1 AND 1200);
ALTER TABLE governance_drafts ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1));
