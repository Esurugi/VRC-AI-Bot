CREATE TABLE knowledge_documents (
  id INTEGER PRIMARY KEY,
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  submitted_by TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('public','limited','unknown')),
  source_url TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  body_sha256 TEXT NOT NULL CHECK (length(body_sha256) = 64),
  fetched_at TEXT NOT NULL,
  UNIQUE (guild_id,channel_id,scope,source_url)
);
CREATE INDEX knowledge_scope ON knowledge_documents(guild_id,scope,channel_id);
CREATE VIRTUAL TABLE knowledge_fts USING fts5(
  title, body, content='knowledge_documents', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER knowledge_ai AFTER INSERT ON knowledge_documents BEGIN
  INSERT INTO knowledge_fts(rowid,title,body) VALUES(new.id,new.title,new.body);
END;
CREATE TRIGGER knowledge_ad AFTER DELETE ON knowledge_documents BEGIN
  INSERT INTO knowledge_fts(knowledge_fts,rowid,title,body) VALUES('delete',old.id,old.title,old.body);
END;
CREATE TRIGGER knowledge_au AFTER UPDATE OF title,body ON knowledge_documents BEGIN
  INSERT INTO knowledge_fts(knowledge_fts,rowid,title,body) VALUES('delete',old.id,old.title,old.body);
  INSERT INTO knowledge_fts(rowid,title,body) VALUES(new.id,new.title,new.body);
END;
