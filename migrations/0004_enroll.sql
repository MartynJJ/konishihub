CREATE TABLE enroll_codes (
  hash TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  expires_at TEXT NOT NULL
);
