-- Pictures, diagrams and 3D models. Files are write-once.
CREATE TABLE files (
  path TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  data BLOB NOT NULL,
  author TEXT NOT NULL,
  holder TEXT,
  created_at TEXT NOT NULL
);
