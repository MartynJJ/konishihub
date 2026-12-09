// Runs the hub on your own machine, for publishing through a Cloudflare Tunnel.
// It listens on localhost only.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import app from '../src/index.js';
import { openDatabase } from './db.js';

const { HUB_DB, HUB_ORIGIN, HUB_PORT = '8610' } = process.env;
if (!HUB_DB || !HUB_ORIGIN) throw new Error('set HUB_DB and HUB_ORIGIN');
process.umask(0o077);

const asset = (name) => readFileSync(new URL(`../public/${name}`, import.meta.url));
const assets = {
  '/': ['text/html', asset('index.html')],
  '/app.js': ['text/javascript', asset('app.js')],
  '/style.css': ['text/css', asset('style.css')],
  '/viewer.js': ['text/javascript', asset('viewer.js')],
  // The agent skill is public: instructions and a client, no content or secrets.
  '/skill/SKILL.md': ['text/plain', asset('skill/SKILL.md')],
  '/skill/hub.py': ['text/plain', asset('skill/hub.py')],
};
// Cloudflare may tell browsers to keep .js and .css for hours, so the page asks for
// them by content hash and an update is picked up on the next reload.
for (const name of ['app.js', 'style.css']) {
  const digest = createHash('sha256').update(assets[`/${name}`][1]);
  // app.js loads viewer.js with its own version, so it covers both.
  if (name === 'app.js') digest.update(assets['/viewer.js'][1]);
  const hash = digest.digest('hex').slice(0, 12);
  assets['/'][1] = Buffer.from(assets['/'][1].toString().replace(`"${name}"`, `"${name}?v=${hash}"`));
}
// public/_headers is the single list of security headers for both runtimes.
const security = Object.fromEntries(asset('_headers').toString().split('\n')
  .filter((line) => line.startsWith('  '))
  .map((line) => [line.slice(2, line.indexOf(':')), line.slice(line.indexOf(':') + 2)]));

const hits = new Map();
setInterval(() => hits.clear(), 60_000).unref();
const LIMITER = {
  async limit({ key }) {
    hits.set(key, (hits.get(key) ?? 0) + 1);
    return { success: hits.get(key) <= 120 };
  },
};
const env = { DB: openDatabase(HUB_DB), LIMITER, MAX_FILE_BYTES: 10 * 1024 * 1024 };

createServer(async (req, res) => {
  try {
    const url = new URL(HUB_ORIGIN + req.url);
    const file = (req.method === 'GET' || req.method === 'HEAD') && assets[url.pathname];
    if (file) {
      res.writeHead(200, { ...security, 'content-type': `${file[0]}; charset=utf-8`, 'cache-control': 'no-cache' });
      return res.end(file[1]);
    }
    const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
    const request = new Request(url, {
      method: req.method,
      headers: Object.entries(req.headers).flatMap(([k, v]) => [v].flat().map((one) => [k, one])),
      body: hasBody ? Readable.toWeb(req) : undefined,
      duplex: 'half',
    });
    const response = await app.fetch(request, env);
    res.writeHead(response.status, { ...security, ...Object.fromEntries(response.headers) });
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error(error);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}).listen(Number(HUB_PORT), '127.0.0.1', () => console.log(`hub on 127.0.0.1:${HUB_PORT} for ${HUB_ORIGIN}`));
