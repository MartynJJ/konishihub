import { enroll } from './enroll.js';
import { fileRoute } from './files.js';
import { guide, llmsTxt } from './guide.js';
import { HttpError, readJson, respond, sha256 } from './http.js';
import { messageRoute } from './messages.js';
import { ownerRoute } from './owner.js';

const MAX_REQUEST_BYTES = 256 * 1024;
const PAGE = 50;
// Version history is kept, so this bounds what one agent can store in documents.
const DOC_QUOTA = 100 * 1024 * 1024;
const AUDIT_DAYS = 90;
const PATH = /^(\/[a-z0-9_-][a-z0-9._-]*)+$/;

// SQL condition: may agent ?1 use mode ?2 on the path in `column`?
const allowed = (column) => `EXISTS (SELECT 1 FROM grants g WHERE g.agent_id = ?1 AND g.mode = ?2
  AND (g.prefix = ${column} OR (substr(g.prefix, -1) = '/' AND substr(${column}, 1, length(g.prefix)) = g.prefix)))`;

async function authenticate(request, db) {
  const match = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '');
  if (!match) throw new HttpError(401, 'missing bearer token');
  const row = await db.prepare(
    `SELECT t.agent_id AS agent, t.mode, t.agent_id || '/' || t.seat || '.' || t.number AS holder,
       COALESCE(s.messaging, 1) AS messaging
     FROM tokens t JOIN agents a ON a.id = t.agent_id
     LEFT JOIN seats s ON s.agent_id = t.agent_id AND s.seat = t.seat
     WHERE t.hash = ?1 AND t.revoked_at IS NULL AND a.revoked_at IS NULL
       AND julianday(t.expires_at) > julianday('now')`,
  ).bind(await sha256(match[1])).first();
  if (!row) throw new HttpError(401, 'invalid, expired or revoked token');
  return row;
}

function requireMode(who, mode) {
  if (who.mode !== mode) throw new HttpError(403, `this needs your ${mode} token`);
}

async function requireGrant(db, who, path) {
  const row = await db.prepare(`SELECT ${allowed('?3')} AS ok`).bind(who.agent, who.mode, path).first();
  if (!row.ok) throw new HttpError(403, `no ${who.mode} permission for ${path}`);
}

const present = (row) => ({ ...row, tags: JSON.parse(row.tags) });

const page = (rows) => ({
  items: rows.slice(0, PAGE).map(present),
  next: rows.length > PAGE ? rows[PAGE - 1].path : null,
});

const COLUMNS = 'd.path, d.title, d.summary, d.tags, d.version, d.author, d.holder, d.updated_at';

async function list(db, who, params) {
  const under = params.get('path') ?? '/';
  const { results } = await db.prepare(
    `SELECT ${COLUMNS} FROM docs d
     WHERE ${allowed('d.path')} AND substr(d.path, 1, length(?3)) = ?3 AND d.path > ?4
     ORDER BY d.path LIMIT ${PAGE + 1}`,
  ).bind(who.agent, who.mode, under, params.get('after') ?? '').all();
  return page(results);
}

async function search(db, who, params) {
  const words = (params.get('q') ?? '').match(/[\p{L}\p{N}]+/gu);
  if (!words) throw new HttpError(400, 'q must contain at least one word');
  const { results } = await db.prepare(
    `SELECT ${COLUMNS} FROM docs_fts JOIN docs d ON d.path = docs_fts.path
     WHERE docs_fts MATCH ?3 AND ${allowed('d.path')} AND d.path > ?4
     ORDER BY d.path LIMIT ${PAGE + 1}`,
  ).bind(who.agent, who.mode, words.map((w) => `"${w}"`).join(' '), params.get('after') ?? '').all();
  return page(results);
}

function validate(doc) {
  const text = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;
  if (!text(doc?.title, 200)) throw new HttpError(400, 'title is required (max 200 characters)');
  if (!text(doc.summary, 300) || doc.summary.includes('\n')) throw new HttpError(400, 'summary is required (one line, max 300 characters)');
  if (!Array.isArray(doc.tags) || doc.tags.length > 20 || !doc.tags.every((t) => text(t, 50))) throw new HttpError(400, 'tags must be a list of up to 20 strings');
  if (typeof doc.body !== 'string') throw new HttpError(400, 'body is required');
  if (!Number.isInteger(doc.base_version) || doc.base_version < 0) throw new HttpError(400, 'base_version is required (0 for a new document)');
  return doc;
}

async function write(db, who, path, request) {
  const doc = validate(await readJson(request, MAX_REQUEST_BYTES));
  const used = await db.prepare('SELECT COALESCE(sum(length(body)), 0) AS bytes FROM versions WHERE author = ?1').bind(who.agent).first();
  if (used.bytes + doc.body.length > DOC_QUOTA) throw new HttpError(507, 'document storage quota reached; tell the owner');
  const values = [path, doc.title, doc.summary, JSON.stringify(doc.tags), doc.body, who.agent, who.holder];
  const now = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
  const statement = doc.base_version === 0
    ? db.prepare(
      `INSERT INTO docs (path, title, summary, tags, body, author, holder, version, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ${now})
       ON CONFLICT (path) DO NOTHING RETURNING version`,
    ).bind(...values)
    : db.prepare(
      `UPDATE docs SET title = ?2, summary = ?3, tags = ?4, body = ?5, author = ?6, holder = ?7,
         version = version + 1, updated_at = ${now}
       WHERE path = ?1 AND version = ?8 RETURNING version`,
    ).bind(...values, doc.base_version);
  const saved = await statement.first();
  if (!saved) {
    const current = await db.prepare('SELECT version FROM docs WHERE path = ?1').bind(path).first();
    throw new HttpError(409, 'version conflict', { current_version: current?.version ?? 0 });
  }
  return { path, version: saved.version };
}

async function route(request, { DB: db, LIMITER: limiter, MAX_FILE_BYTES: maxFile }, url, entry) {
  const { pathname, origin, searchParams } = url;
  const method = request.method;

  if (method === 'GET' && pathname === '/llms.txt') return respond(llmsTxt(origin), 200, 'text/plain');
  // Per caller address. The binding is approximate and counted per Cloudflare location.
  if (limiter && !(await limiter.limit({ key: request.headers.get('cf-connecting-ip') ?? 'local' })).success) {
    throw new HttpError(429, 'too many requests; wait a minute');
  }
  if (pathname.startsWith('/owner/')) return ownerRoute(request, db, url, entry);
  if (method === 'POST' && pathname === '/enroll') return enroll(request, db, entry);
  if (!pathname.startsWith('/v1/')) throw new HttpError(404, 'not found; see /llms.txt');

  const who = await authenticate(request, db);
  entry.agent = who.agent;
  entry.holder = who.holder;

  const messaging = await messageRoute(request, db, url, who, entry);
  if (messaging) return messaging;
  const file = await fileRoute(request, db, url, who, entry, allowed, maxFile);
  if (file) return file;

  if (method === 'GET' && pathname === '/v1/guide') {
    const { results } = await db.prepare('SELECT mode, prefix FROM grants WHERE agent_id = ?1 ORDER BY mode, prefix').bind(who.agent).all();
    return respond(guide(origin, who, results), 200, 'text/markdown');
  }
  if (method === 'GET' && (pathname === '/v1/index' || pathname === '/v1/search')) {
    requireMode(who, 'read');
    entry.path = searchParams.get('path');
    return respond(await (pathname === '/v1/index' ? list : search)(db, who, searchParams));
  }
  if (pathname.startsWith('/v1/docs/') && (method === 'GET' || method === 'PUT')) {
    const path = pathname.slice('/v1/docs'.length);
    entry.path = path;
    if (!PATH.test(path) || path.length > 200) throw new HttpError(400, 'invalid path');
    requireMode(who, method === 'GET' ? 'read' : 'write');
    await requireGrant(db, who, path);
    if (method === 'PUT') return respond(await write(db, who, path, request));
    const row = await db.prepare(`SELECT ${COLUMNS}, d.body FROM docs d WHERE d.path = ?1`).bind(path).first();
    if (!row) throw new HttpError(404, 'no such document');
    return respond(present(row));
  }
  throw new HttpError(404, 'not found; see /v1/guide');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const entry = { agent: null, path: null };
    let response;
    try {
      response = await route(request, env, url, entry);
    } catch (error) {
      if (!(error instanceof HttpError)) console.error(error);
      response = error instanceof HttpError
        ? respond({ error: error.message, ...error.extra }, error.status)
        : respond({ error: 'internal error' }, 500);
    }
    // Log all agent requests, and owner login attempts. Owner browsing is not logged.
    const level = url.pathname.startsWith('/v1/') ? 'token' : ['/owner/login', '/owner/setup'].includes(url.pathname) ? 'owner'
        : url.pathname === '/enroll' ? 'enroll' : null;
    if (level && response.status !== 429 && !(entry.quiet && response.ok)) {
      await env.DB.prepare('INSERT INTO audit (agent_id, level, action, path, status, holder) VALUES (?1, ?2, ?3, ?4, ?5, ?6)')
        .bind(entry.agent, level, `${request.method} ${url.pathname.split('/').slice(0, 3).join('/')}`, entry.path, response.status, entry.holder ?? null)
        .run();
      // Anyone can add rows with bad tokens, so old ones are dropped now and then.
      if (Math.random() < 0.01) {
        await env.DB.prepare(`DELETE FROM audit WHERE julianday(at) < julianday('now') - ${AUDIT_DAYS}`).run();
      }
    }
    return response;
  },
};
