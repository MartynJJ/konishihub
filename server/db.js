// The part of Cloudflare's D1 interface the app uses, on Node's built-in SQLite.
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(file) {
  const sqlite = new DatabaseSync(file);
  sqlite.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000');
  migrate(sqlite);

  const prepare = (sql) => {
    // The app uses numbered parameters (?1); bind them by name so repeats work.
    const numbered = /\?\d/.test(sql);
    const text = sql.replace(/\?(\d+)/g, ':p$1');
    const bound = (values) => {
      const args = numbered ? [Object.fromEntries(values.map((v, i) => [`p${i + 1}`, v]))] : values;
      const statement = () => sqlite.prepare(text);
      return {
        first: async () => statement().get(...args) ?? null,
        all: async () => ({ results: statement().all(...args) }),
        run: async () => statement().run(...args),
        runSync: () => statement().run(...args),
      };
    };
    return { ...bound([]), bind: (...values) => bound(values) };
  };

  return {
    prepare,
    async batch(statements) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) s.runSync();
        sqlite.exec('COMMIT');
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
    exec: (sql) => sqlite.exec(sql),
  };
}

function migrate(sqlite) {
  sqlite.exec('CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY)');
  const folder = new URL('../migrations/', import.meta.url);
  for (const name of readdirSync(folder).sort()) {
    sqlite.exec('BEGIN IMMEDIATE');
    if (!sqlite.prepare('SELECT 1 FROM _migrations WHERE name = ?').get(name)) {
      sqlite.exec(readFileSync(new URL(name, folder), 'utf8'));
      sqlite.prepare('INSERT INTO _migrations VALUES (?)').run(name);
    }
    sqlite.exec('COMMIT');
  }
}
