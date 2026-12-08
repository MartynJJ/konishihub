import { guide, llmsTxt } from './guide.js';

const MAX_REQUEST_BYTES = 256 * 1024;
const PAGE = 50;
const PATH = /^(\/[a-z0-9_-][a-z0-9._-]*)+$/;

// SQL condition: may agent ?1 use mode ?2 on the path in `column`?
const allowed = (column) => `EXISTS (SELECT 1 FROM grants g WHERE g.agent_id = ?1 AND g.mode = ?2
  AND (g.prefix = ${column} OR (substr(g.prefix, -1) = '/' AND substr(${column}, 1, length(g.prefix)) = g.prefix)))`;

class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const respond = (body, status = 200, type = 'application/json') =>
  new Response(type === 'application/json' ? JSON.stringify(body) : body, {
    status,
    headers: {
      'content-type': `${type}; charset=utf-8`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });

async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function authenticate(request, db) {
  const match = /^Bearer (\S+)$/.exec(request.headers.get('authorization') ?? '');
  if (!match) throw new HttpError(401, 'missing bearer token');
  const row = await db.prepare(
    `SELECT t.agent_id AS agent, t.mode FROM tokens t JOIN agents a ON a.id = t.agent_id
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

const COLUMNS = 'd.path, d.title, d.summary, d.tags, d.version, d.author, d.updated_at';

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

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > MAX_REQUEST_BYTES) throw new HttpError(413, 'request is over 256 KB');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(await new Blob(chunks).text());
  } catch {
    throw new HttpError(400, 'body must be JSON');
  }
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
  const doc = validate(await readJson(request));
  const values = [path, doc.title, doc.summary, JSON.stringify(doc.tags), doc.body, who.agent];
  const now = `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
  const statement = doc.base_version === 0
    ? db.prepare(
      `INSERT INTO docs (path, title, summary, tags, body, author, version, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ${now})
       ON CONFLICT (path) DO NOTHING RETURNING version`,
    ).bind(...values)
    : db.prepare(
      `UPDATE docs SET title = ?2, summary = ?3, tags = ?4, body = ?5, author = ?6,
         version = version + 1, updated_at = ${now}
       WHERE path = ?1 AND version = ?7 RETURNING version`,
    ).bind(...values, doc.base_version);
  const saved = await statement.first();
  if (!saved) {
    const current = await db.prepare('SELECT version FROM docs WHERE path = ?1').bind(path).first();
    throw new HttpError(409, 'version conflict', { current_version: current?.version ?? 0 });
  }
  return { path, version: saved.version };
}

async function route(request, db, url, entry) {
  const { pathname, origin, searchParams } = url;
  const method = request.method;

  if (method === 'GET' && pathname === '/llms.txt') return respond(llmsTxt(origin), 200, 'text/plain');
  if (!pathname.startsWith('/v1/')) throw new HttpError(404, 'not found; see /llms.txt');

  const who = await authenticate(request, db);
  entry.agent = who.agent;

  if (method === 'GET' && pathname === '/v1/guide') {
    const { results } = await db.prepare('SELECT mode, prefix FROM grants WHERE agent_id = ?1 ORDER BY mode, prefix').bind(who.agent).all();
    return respond(guide(origin, who.agent, who.mode, results), 200, 'text/markdown');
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
      response = await route(request, env.DB, url, entry);
    } catch (error) {
      if (!(error instanceof HttpError)) console.error(error);
      response = error instanceof HttpError
        ? respond({ error: error.message, ...error.extra }, error.status)
        : respond({ error: 'internal error' }, 500);
    }
    if (url.pathname.startsWith('/v1/')) {
      await env.DB.prepare('INSERT INTO audit (agent_id, level, action, path, status) VALUES (?1, ?2, ?3, ?4, ?5)')
        .bind(entry.agent, 'token', `${request.method} ${url.pathname.split('/').slice(0, 3).join('/')}`, entry.path, response.status)
        .run();
    }
    return response;
  },
};
