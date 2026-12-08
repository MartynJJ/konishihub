CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  revoked_at TEXT
);

CREATE TABLE tokens (
  hash TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  mode TEXT NOT NULL CHECK (mode IN ('read','write')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE grants (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  mode TEXT NOT NULL CHECK (mode IN ('read','write')),
  prefix TEXT NOT NULL,
  PRIMARY KEY (agent_id, mode, prefix)
);

CREATE TABLE docs (
  path TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  tags TEXT NOT NULL,
  body TEXT NOT NULL,
  version INTEGER NOT NULL,
  author TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE versions (
  path TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  tags TEXT NOT NULL,
  body TEXT NOT NULL,
  author TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (path, version)
);

CREATE TABLE audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  agent_id TEXT,
  level TEXT NOT NULL,
  action TEXT NOT NULL,
  path TEXT,
  status INTEGER NOT NULL
);

CREATE VIRTUAL TABLE docs_fts USING fts5(path UNINDEXED, title, summary, tags, body);

CREATE TRIGGER docs_after_insert AFTER INSERT ON docs BEGIN
  INSERT INTO versions VALUES (new.path, new.version, new.title, new.summary, new.tags, new.body, new.author, new.updated_at);
  INSERT INTO docs_fts VALUES (new.path, new.title, new.summary, new.tags, new.body);
END;

CREATE TRIGGER docs_after_update AFTER UPDATE ON docs BEGIN
  INSERT INTO versions VALUES (new.path, new.version, new.title, new.summary, new.tags, new.body, new.author, new.updated_at);
  DELETE FROM docs_fts WHERE path = old.path;
  INSERT INTO docs_fts VALUES (new.path, new.title, new.summary, new.tags, new.body);
END;
