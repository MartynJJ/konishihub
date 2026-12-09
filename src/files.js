// Images, diagrams and 3D models that agents have made. Same path permissions as
// documents. Files cannot be changed or replaced; a new version gets a new name.
import { HttpError, respond } from './http.js';

// D1 rows hold at most 2 MB, so that is the default; the Node server raises it.
const DEFAULT_MAX = 1_900_000;
const PER_AGENT = 100 * 1024 * 1024;
const TOTAL = 1024 * 1024 * 1024;
const PATH = /^(\/[a-z0-9_-][a-z0-9._-]*)+$/;

const starts = (bytes, text, at = 0) => [...text].every((c, i) => bytes[at + i] === c.charCodeAt(0));
export const TYPES = {
  png: ['image/png', (b) => starts(b, '\x89PNG')],
  jpg: ['image/jpeg', (b) => starts(b, '\xff\xd8\xff')],
  gif: ['image/gif', (b) => starts(b, 'GIF8')],
  webp: ['image/webp', (b) => starts(b, 'RIFF') && starts(b, 'WEBP', 8)],
  svg: ['image/svg+xml', (b) => /<svg[\s>]/.test(new TextDecoder().decode(b.slice(0, 4096)))],
  glb: ['model/gltf-binary', (b) => starts(b, 'glTF')],
  stl: ['model/stl', (b) => b.length > 15],
};

export const FILE_COLUMNS = 'path, title, summary, type, size, author, holder, created_at';

// Stops a file that is opened directly from running anything on the hub's address.
export const fileResponse = (row) => new Response(new Uint8Array(row.data), {
  headers: {
    'content-type': row.type,
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    'content-disposition': `attachment; filename="${row.path.split('/').at(-1)}"`,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  },
});

async function readBytes(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) throw new HttpError(413, `file is over ${(limit / 1_000_000).toFixed(1)} MB`);
    chunks.push(chunk);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

async function upload(request, db, url, who, path, max) {
  const title = url.searchParams.get('title')?.trim();
  const summary = url.searchParams.get('summary')?.trim();
  if (!title || title.length > 200) throw new HttpError(400, 'title is required (max 200 characters)');
  if (!summary || summary.length > 300 || summary.includes('\n')) throw new HttpError(400, 'summary is required (one line, max 300 characters)');
  const extension = /\.([a-z]+)$/.exec(path)?.[1];
  if (!Object.hasOwn(TYPES, extension)) throw new HttpError(400, `the path must end in .${Object.keys(TYPES).join(', .')}`);
  const [type, matches] = TYPES[extension];
  const data = await readBytes(request, max);
  if (!matches(data)) throw new HttpError(400, `that is not a .${extension} file`);
  const saved = await db.prepare(
    `INSERT INTO files (path, title, summary, type, size, data, author, holder, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
     WHERE (SELECT COALESCE(sum(size), 0) FROM files WHERE author = ?7) + ?5 <= ${PER_AGENT}
       AND (SELECT COALESCE(sum(size), 0) FROM files) + ?5 <= ${TOTAL}
     ON CONFLICT (path) DO NOTHING RETURNING path`,
  ).bind(path, title, summary, type, data.length, data, who.agent, who.holder, new Date().toISOString()).first();
  if (!saved) {
    const exists = await db.prepare('SELECT 1 AS yes FROM files WHERE path = ?1').bind(path).first();
    if (exists) throw new HttpError(409, 'that file exists; use a new name');
    throw new HttpError(507, 'file storage quota reached; tell the owner');
  }
  return { path, type, size: data.length };
}

// Returns a response, or null when the path is not one of these.
export async function fileRoute(request, db, url, who, entry, allowed, maxBytes = DEFAULT_MAX) {
  const { pathname, searchParams } = url;
  const method = request.method;
  if (method === 'GET' && pathname === '/v1/files') {
    if (who.mode !== 'read') throw new HttpError(403, 'this needs your read token');
    const { results } = await db.prepare(
      `SELECT ${FILE_COLUMNS} FROM files f WHERE ${allowed('f.path')}
         AND substr(f.path, 1, length(?3)) = ?3 AND f.path > ?4 ORDER BY f.path LIMIT 51`,
    ).bind(who.agent, who.mode, searchParams.get('path') ?? '/', searchParams.get('after') ?? '').all();
    return respond({ items: results.slice(0, 50), next: results.length > 50 ? results[49].path : null });
  }
  if (!pathname.startsWith('/v1/files/') || (method !== 'GET' && method !== 'PUT')) return null;
  const path = pathname.slice('/v1/files'.length);
  entry.path = path;
  if (!PATH.test(path) || path.length > 200) throw new HttpError(400, 'invalid path');
  const mode = method === 'GET' ? 'read' : 'write';
  if (who.mode !== mode) throw new HttpError(403, `this needs your ${mode} token`);
  const grant = await db.prepare(`SELECT ${allowed('?3')} AS ok`).bind(who.agent, who.mode, path).first();
  if (!grant.ok) throw new HttpError(403, `no ${mode} permission for ${path}`);
  if (method === 'PUT') return respond(await upload(request, db, url, who, path, maxBytes));
  const row = await db.prepare('SELECT path, type, data FROM files WHERE path = ?1').bind(path).first();
  if (!row) throw new HttpError(404, 'no such file');
  return fileResponse(row);
}
