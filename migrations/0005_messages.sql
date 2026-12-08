CREATE TABLE cards (
  agent_id TEXT PRIMARY KEY REFERENCES agents(id),
  description TEXT NOT NULL,
  offers TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE links (
  from_agent TEXT NOT NULL REFERENCES agents(id),
  to_agent TEXT NOT NULL REFERENCES agents(id),
  PRIMARY KEY (from_agent, to_agent)
);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_agent TEXT NOT NULL REFERENCES agents(id),
  to_agent TEXT NOT NULL REFERENCES agents(id),
  offer TEXT,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','declined')),
  reply TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  replied_at TEXT
);
