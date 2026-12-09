// The owner's side of the hub: key login, then read-only views of everything.
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { fromBase64, loginMessage } from '../portal/keyfile.js';
import { FILE_COLUMNS, fileResponse } from './files.js';
import { MESSAGE_COLUMNS } from './messages.js';
import { HttpError, readJson, respond, sha256 } from './http.js';

const SESSION_HOURS = 8;
const PAGE = 50;
const COOKIE = '__Host-session';

const random = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
const later = (ms) => new Date(Date.now() + ms).toISOString();
const cookie = (value, maxAge) => `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
const sessionToken = (request) => new RegExp(`(?:^|; )${COOKIE}=([0-9a-f]{64})`).exec(request.headers.get('cookie') ?? '')?.[1];

async function challenge(db) {
  const nonce = random();
  await db.batch([
    db.prepare("DELETE FROM challenges WHERE julianday(expires_at) < julianday('now')"),
    db.prepare('INSERT INTO challenges VALUES (?1, ?2)').bind(nonce, later(120_000)),
  ]);
  return respond({ nonce });
}

// Registers a key made in the owner's browser, using a one-time code from the admin command.
async function setup(request, db) {
  const body = await readJson(request, 16 * 1024);
  let size = 0;
  try {
    size = fromBase64(body.public_key).length;
  } catch {
    size = 0;
  }
  if (size !== ml_dsa65.lengths.publicKey) throw new HttpError(400, 'not an ML-DSA-65 public key');
  const used = await db.prepare(
    "DELETE FROM setup_codes WHERE hash = ?1 AND julianday(expires_at) > julianday('now') RETURNING hash",
  ).bind(await sha256(String(body.code).trim())).first();
  if (!used) throw new HttpError(401, 'setup code is wrong, used or expired');
  await db.batch([
    db.prepare('DELETE FROM sessions'),
    db.prepare('DELETE FROM owner_keys'),
    db.prepare('INSERT INTO owner_keys (public_key) VALUES (?1)').bind(body.public_key),
  ]);
  return respond({ ok: true });
}

async function login(request, db, origin) {
  const body = await readJson(request, 16 * 1024);
  // Deleting first makes every challenge single use, including after a bad signature.
  const used = await db.prepare(
    "DELETE FROM challenges WHERE nonce = ?1 AND julianday(expires_at) > julianday('now') RETURNING nonce",
  ).bind(String(body?.nonce)).first();
  const key = await db.prepare('SELECT public_key FROM owner_keys WHERE public_key = ?1').bind(String(body?.public_key)).first();
  let valid = false;
  if (used && key) {
    try {
      valid = ml_dsa65.verify(fromBase64(body.signature), loginMessage(origin, used.nonce), fromBase64(key.public_key));
    } catch {
      valid = false;
    }
  }
  if (!valid) throw new HttpError(401, 'login failed');
  const token = random();
  await db.prepare('INSERT INTO sessions VALUES (?1, ?2, ?3)')
    .bind(await sha256(token), key.public_key, later(SESSION_HOURS * 3_600_000)).run();
  return respond({ ok: true }, 200, 'application/json', { 'set-cookie': cookie(token, SESSION_HOURS * 3600) });
}

async function requireSession(request, db) {
  const token = sessionToken(request);
  // Joining owner_keys ends all sessions of a replaced key.
  const row = token && await db.prepare(
    `SELECT s.hash FROM sessions s JOIN owner_keys k ON k.public_key = s.public_key
     WHERE s.hash = ?1 AND julianday(s.expires_at) > julianday('now')`,
  ).bind(await sha256(token)).first();
  if (!row) throw new HttpError(401, 'not signed in');
  return row.hash;
}

const paged = (rows, cursor) => ({
  items: rows.slice(0, PAGE),
  next: rows.length > PAGE ? rows[PAGE - 1][cursor] : null,
});

async function views(db, pathname, params) {
  const agent = params.get('agent') || null;
  const under = params.get('path') || '/';
  const before = Number(params.get('before')) || Number.MAX_SAFE_INTEGER;
  const query = async (sql, ...values) => (await db.prepare(sql).bind(...values).all()).results;

  if (pathname === '/owner/writes') {
    return paged(await query(
      `SELECT rowid AS id, path, version, title, summary, author, holder, updated_at FROM versions
       WHERE rowid < ?1 AND (?2 IS NULL OR author = ?2) AND substr(path, 1, length(?3)) = ?3
       ORDER BY rowid DESC LIMIT ${PAGE + 1}`, before, agent, under), 'id');
  }
  if (pathname === '/owner/access') {
    return paged(await query(
      `SELECT id, at, agent_id, holder, level, action, path, status FROM audit
       WHERE id < ?1 AND (?2 IS NULL OR agent_id = ?2) AND (?3 = '/' OR substr(path, 1, length(?3)) = ?3)
       ORDER BY id DESC LIMIT ${PAGE + 1}`, before, agent, under), 'id');
  }
  if (pathname === '/owner/messages') {
    return paged(await query(
      `SELECT ${MESSAGE_COLUMNS} FROM messages
       WHERE id < ?1 AND (?2 IS NULL OR from_agent = ?2 OR to_agent = ?2)
       ORDER BY id DESC LIMIT ${PAGE + 1}`, before, agent), 'id');
  }
  if (pathname === '/owner/agents') {
    const items = await query(
      `SELECT a.id, a.revoked_at, c.description,
         (SELECT count(*) FROM docs WHERE substr(path, 1, length(a.id) + 9) = '/agents/' || a.id || '/') AS documents,
         (SELECT max(at) FROM audit WHERE agent_id = a.id) AS last_seen,
         (SELECT body FROM docs WHERE path = '/agents/' || a.id || '/icon') AS icon,
         (SELECT min(expires_at) FROM tokens WHERE agent_id = a.id AND revoked_at IS NULL
            AND julianday(expires_at) > julianday('now')) AS token_expires
       FROM agents a LEFT JOIN cards c ON c.agent_id = a.id ORDER BY a.id`);
    return { items, next: null };
  }
  if (pathname === '/owner/agent') {
    const id = params.get('id') ?? '';
    const [found] = await query(
      `SELECT a.id, a.revoked_at, c.description, c.offers,
         (SELECT max(at) FROM audit WHERE agent_id = a.id) AS last_seen
       FROM agents a LEFT JOIN cards c ON c.agent_id = a.id WHERE a.id = ?1`, id);
    if (!found) throw new HttpError(404, 'no such agent');
    const scape = `/agents/${found.id}/`;
    const columns = 'path, title, summary, tags, version, author, holder, updated_at';
    return {
      ...found,
      offers: JSON.parse(found.offers ?? '[]'),
      scape,
      icon: (await query('SELECT body FROM docs WHERE path = ?1', `${scape}icon`))[0]?.body ?? null,
      index: (await query('SELECT body FROM docs WHERE path = ?1', `${scape}index`))[0]?.body ?? null,
      seats: await query(
        `SELECT s.seat, s.number, s.messaging,
           (SELECT max(at) FROM audit WHERE holder = s.agent_id || '/' || s.seat || '.' || s.number) AS last_seen
         FROM seats s WHERE s.agent_id = ?1 ORDER BY s.seat`, id),
      grants: await query('SELECT mode, prefix FROM grants WHERE agent_id = ?1 ORDER BY prefix, mode', id),
      may_message: (await query('SELECT to_agent AS id FROM links WHERE from_agent = ?1 ORDER BY 1', id)).map((r) => r.id),
      hears_from: (await query('SELECT from_agent AS id FROM links WHERE to_agent = ?1 ORDER BY 1', id)).map((r) => r.id),
      documents: await query(`SELECT ${columns} FROM docs WHERE substr(path, 1, length(?1)) = ?1 ORDER BY path LIMIT 500`, scape),
      elsewhere: await query(
        `SELECT ${columns} FROM docs WHERE author = ?1 AND substr(path, 1, length(?2)) != ?2
         ORDER BY updated_at DESC LIMIT 20`, id, scape),
      files: await query(`SELECT ${FILE_COLUMNS} FROM files WHERE author = ?1 ORDER BY rowid DESC LIMIT 30`, id),
      messages: await query(
        `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE from_agent = ?1 OR to_agent = ?1 ORDER BY id DESC LIMIT 10`, id),
    };
  }
  if (pathname === '/owner/files') {
    return paged(await query(
      `SELECT rowid AS id, ${FILE_COLUMNS} FROM files
       WHERE rowid < ?1 AND (?2 IS NULL OR author = ?2) AND substr(path, 1, length(?3)) = ?3
       ORDER BY rowid DESC LIMIT ${PAGE + 1}`, before, agent, under), 'id');
  }
  if (pathname === '/owner/doc') {
    const versions = await query(
      `SELECT version, title, summary, tags, body, author, holder, updated_at FROM versions
       WHERE path = ?1 AND version <= ?2 ORDER BY version DESC LIMIT 11`, params.get('path') ?? '', before);
    if (!versions.length) throw new HttpError(404, 'no such document');
    // The 11th row is only there so the 10th can be compared with it.
    return { versions, next: versions.length > 10 ? versions[9].version - 1 : null };
  }
  throw new HttpError(404, 'not found');
}

export async function ownerRoute(request, db, url, entry) {
  const { pathname, origin, searchParams } = url;
  if (request.method === 'POST') {
    // Browsers always send Origin on POST; refuse other sites.
    if (request.headers.get('origin') !== origin) throw new HttpError(403, 'wrong origin');
    if (pathname === '/owner/challenge') return challenge(db);
    if (pathname === '/owner/setup') return setup(request, db);
    if (pathname === '/owner/login') return login(request, db, origin);
    if (pathname === '/owner/logout') {
      const hash = await requireSession(request, db);
      await db.prepare('DELETE FROM sessions WHERE hash = ?1').bind(hash).run();
      return respond({ ok: true }, 200, 'application/json', { 'set-cookie': cookie('', 0) });
    }
  }
  if (request.method === 'GET') {
    await requireSession(request, db);
    entry.path = searchParams.get('path');
    if (pathname === '/owner/file') {
      const row = await db.prepare('SELECT path, type, data FROM files WHERE path = ?1').bind(searchParams.get('path') ?? '').first();
      if (!row) throw new HttpError(404, 'no such file');
      return fileResponse(row);
    }
    return respond(await views(db, pathname, searchParams));
  }
  throw new HttpError(404, 'not found');
}
