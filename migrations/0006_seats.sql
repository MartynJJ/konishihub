-- A scape can have several seats (jobs), each held by numbered successive agents.
CREATE TABLE seats (
  agent_id TEXT NOT NULL REFERENCES agents(id),
  seat TEXT NOT NULL,
  number INTEGER NOT NULL,
  messaging INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (agent_id, seat)
);
INSERT INTO seats (agent_id, seat, number) SELECT DISTINCT agent_id, 'main', 1 FROM tokens WHERE revoked_at IS NULL;

ALTER TABLE tokens ADD COLUMN seat TEXT NOT NULL DEFAULT 'main';
ALTER TABLE tokens ADD COLUMN number INTEGER NOT NULL DEFAULT 1;
ALTER TABLE enroll_codes ADD COLUMN seat TEXT NOT NULL DEFAULT 'main';
ALTER TABLE enroll_codes ADD COLUMN messaging INTEGER NOT NULL DEFAULT 1;
ALTER TABLE docs ADD COLUMN holder TEXT;
ALTER TABLE versions ADD COLUMN holder TEXT;
ALTER TABLE messages ADD COLUMN from_holder TEXT;
ALTER TABLE messages ADD COLUMN reply_holder TEXT;
ALTER TABLE audit ADD COLUMN holder TEXT;

DROP TRIGGER docs_after_insert;

DROP TRIGGER docs_after_update;

CREATE TRIGGER docs_after_insert AFTER INSERT ON docs BEGIN
  INSERT INTO versions VALUES (new.path, new.version, new.title, new.summary, new.tags, new.body, new.author, new.updated_at, new.holder);
  INSERT INTO docs_fts VALUES (new.path, new.title, new.summary, new.tags, new.body);
END;

CREATE TRIGGER docs_after_update AFTER UPDATE ON docs BEGIN
  INSERT INTO versions VALUES (new.path, new.version, new.title, new.summary, new.tags, new.body, new.author, new.updated_at, new.holder);
  DELETE FROM docs_fts WHERE path = old.path;
  INSERT INTO docs_fts VALUES (new.path, new.title, new.summary, new.tags, new.body);
END;
