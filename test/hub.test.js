import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { diffLines } from '../portal/diff.js';
import { createKeyFile, signLogin } from '../portal/keyfile.js';

// End to end: a real local Worker and database, set up with the real admin commands.
const state = mkdtempSync(join(tmpdir(), 'hub-test-'));
const config = ['--config', 'wrangler.example.jsonc'];
// Drop every HUB_* setting from the caller's shell: an exported HUB_DB once sent the
// admin commands to a real database.
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('HUB_') || name === 'HUB_RUNTIME'));
const env = { ...inherited, HUB_STATE: state, HUB_CONFIG: 'wrangler.example.jsonc' };
const port = 8799;
const tokens = {};
let server;

// HUB_RUNTIME=node runs the same tests against the self-hosted server.
const node = process.env.HUB_RUNTIME === 'node';
if (node) env.HUB_DB = join(state, 'hub.db');

const wrangler = (...args) => execFileSync('npx', ['wrangler', ...args, ...config], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const admin = (...args) => execFileSync('node', ['scripts/admin.mjs', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sql = (command) => node
  ? JSON.parse(execFileSync('node', ['-e', `const {DatabaseSync}=require('node:sqlite');process.stdout.write(JSON.stringify(new DatabaseSync(process.argv[1]).prepare(process.argv[2]).all()))`, env.HUB_DB, command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
  : JSON.parse(wrangler('d1', 'execute', 'DB', '--local', '--persist-to', state, '--json', '--command', command))[0].results;

before(async () => {
  if (node) execFileSync('npm', ['run', 'build'], { stdio: 'pipe' });
  else wrangler('d1', 'migrations', 'apply', 'DB', '--local', '--persist-to', state);
  for (const a of ['alice', 'bob', 'gone']) {
    admin('add-agent', a);
    for (const m of ['read', 'write']) tokens[`${a}-${m}`] = admin('token', a, m).trim().split('\n').at(-1);
  }
  tokens.expired = admin('token', 'alice', 'read').trim().split('\n').at(-1);
  sql("UPDATE tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE rowid = (SELECT max(rowid) FROM tokens)");
  admin('revoke', 'gone');

  server = node
    ? spawn('node', ['server/index.js'], { env: { ...env, HUB_PORT: String(port), HUB_ORIGIN: `http://127.0.0.1:${port}` }, stdio: 'ignore', detached: true })
    : spawn('npx', ['wrangler', 'dev', '--port', String(port), '--persist-to', state, ...config], { env, stdio: 'ignore', detached: true });
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/llms.txt`)).ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('wrangler dev did not start');
});

after(() => {
  if (server) process.kill(-server.pid);
  rmSync(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const call = (path, name, init = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers: { connection: 'close', ...(name && { authorization: `Bearer ${tokens[name] ?? name}` }) },
  });
const put = (path, token, extra = {}) =>
  call(`/v1/docs${path}`, token, {
    method: 'PUT',
    body: JSON.stringify({ title: 'T', summary: 'S', tags: ['x'], body: 'zebra notes', base_version: 0, ...extra }),
  });

test('llms.txt is public; the API is not', async () => {
  assert.equal((await call('/llms.txt')).status, 200);
  for (const token of [undefined, 'wrong', 'expired', 'gone-read']) {
    assert.equal((await call('/v1/index', token)).status, 401, String(token));
  }
});

test('read and write tokens are separate', async () => {
  assert.equal((await put('/agents/alice/note', 'alice-read')).status, 403);
  assert.equal((await put('/agents/alice/note', 'alice-write')).status, 200);
  assert.equal((await call('/v1/docs/agents/alice/note', 'alice-write')).status, 403);
  assert.equal((await call('/v1/index', 'alice-write')).status, 403);
  const doc = await (await call('/v1/docs/agents/alice/note', 'alice-read')).json();
  assert.equal(doc.author, 'alice');
  assert.deepEqual(doc.tags, ['x']);
});

test('another agent cannot read, write, list or search it without a grant', async () => {
  assert.equal((await call('/v1/docs/agents/alice/note', 'bob-read')).status, 403);
  assert.equal((await put('/agents/alice/other', 'bob-write')).status, 403);
  assert.deepEqual((await (await call('/v1/index', 'bob-read')).json()).items, []);
  assert.deepEqual((await (await call('/v1/search?q=zebra', 'bob-read')).json()).items, []);

  admin('grant', 'bob', 'read', '/agents/alice/note');
  assert.equal((await call('/v1/docs/agents/alice/note', 'bob-read')).status, 200);
  assert.equal((await call('/v1/docs/agents/alice/note-2', 'bob-read')).status, 403);
  assert.equal((await (await call('/v1/search?q=zebra', 'bob-read')).json()).items.length, 1);
  assert.equal((await put('/agents/alice/note', 'bob-write', { base_version: 1 })).status, 403);
});

test('stale writes conflict and history is kept', async () => {
  assert.equal((await put('/agents/alice/v', 'alice-write')).status, 200);
  assert.equal((await put('/agents/alice/v', 'alice-write')).status, 409);
  assert.equal((await put('/agents/alice/v', 'alice-write', { base_version: 1, body: 'giraffe' })).status, 200);
  const stale = await put('/agents/alice/v', 'alice-write', { base_version: 1 });
  assert.equal((await stale.json()).current_version, 2);
  const [{ n }] = sql("SELECT count(*) AS n FROM versions WHERE path = '/agents/alice/v'");
  assert.equal(n, 2);
  assert.equal((await (await call('/v1/search?q=giraffe', 'alice-read')).json()).items.length, 1);
});

test('bad input is rejected', async () => {
  assert.equal((await put('/agents/alice/Bad%20Path', 'alice-write')).status, 400);
  assert.equal((await put('/agents/alice/x', 'alice-write', { title: '' })).status, 400);
  assert.equal((await put('/agents/alice/x', 'alice-write', { body: 'a'.repeat(300_000) })).status, 413);
  assert.equal((await put('/agents/alice/%2e%2e/bob/x', 'alice-write')).status, 403);
  assert.equal((await call('/v1/search?q=%22*', 'alice-read')).status, 400);
});

test('refusals are audited without storing tokens', async () => {
  const results = sql('SELECT * FROM audit');
  assert.ok(results.some((r) => r.status === 403 && r.agent_id === 'bob'));
  assert.ok(results.some((r) => r.status === 401 && r.agent_id === null));
  assert.ok(!JSON.stringify(results).includes(tokens['alice-write']));
});

const origin = `http://127.0.0.1:${port}`;
const passphrase = 'test passphrase only';
const post = (path, body, headers = {}) =>
  fetch(origin + path, { method: 'POST', headers: { origin, ...headers }, body: body && JSON.stringify(body) });
const nonceFor = async () => (await (await post('/owner/challenge')).json()).nonce;

test('owner signs in with the key file and sees writes, history and refusals', async () => {
  const keyPath = join(state, 'owner.key');
  execFileSync('node', ['scripts/admin.mjs', 'owner-key', keyPath], { env: { ...env, HUB_PASSPHRASE: passphrase }, stdio: 'pipe' });
  const file = JSON.parse(readFileSync(keyPath, 'utf8'));

  assert.equal((await fetch(`${origin}/owner/writes`)).status, 401);
  assert.equal((await call('/owner/writes', 'alice-read')).status, 401, 'agent tokens do not open the portal');
  await assert.rejects(signLogin(file, 'wrong passphrase!', origin, 'x'), /wrong passphrase/);

  // A signature made for another site is refused.
  let nonce = await nonceFor();
  const elsewhere = await signLogin(file, passphrase, 'https://evil.example', nonce);
  assert.equal((await post('/owner/login', { nonce, ...elsewhere })).status, 401);

  nonce = await nonceFor();
  const signed = await signLogin(file, passphrase, origin, nonce);
  assert.equal((await post('/owner/login', { nonce, ...signed }, { origin: 'https://evil.example' })).status, 403);
  const login = await post('/owner/login', { nonce, ...signed });
  assert.equal(login.status, 200);
  assert.equal((await post('/owner/login', { nonce, ...signed })).status, 401, 'challenge is single use');
  const setCookie = login.headers.get('set-cookie');
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict']) assert.ok(setCookie.includes(flag));
  const headers = { cookie: setCookie.split(';')[0] };
  const get = async (path) => (await fetch(origin + path, { headers })).json();

  const writes = await get('/owner/writes?agent=alice&path=/agents/alice/v');
  assert.deepEqual(writes.items.map((w) => [w.version, w.author]), [[2, 'alice'], [1, 'alice']]);
  const doc = await get('/owner/doc?path=/agents/alice/v');
  assert.deepEqual(doc.versions.map((v) => v.body), ['giraffe', 'zebra notes']);
  const access = await get('/owner/access?agent=bob');
  assert.ok(access.items.some((a) => a.status === 403));

  assert.equal((await post('/owner/logout', undefined, headers)).status, 200);
  assert.equal((await fetch(`${origin}/owner/writes`, { headers })).status, 401);
});

test('portal page is served with a strict content policy', async () => {
  const response = await fetch(`${origin}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal((await fetch(`${origin}/app.js`)).status, 200);
  if (node) {
    const html = await response.text();
    assert.match(html, /app\.js\?v=[0-9a-f]{12}/);
    assert.match(html, /style\.css\?v=[0-9a-f]{12}/);
  }
});

test('a setup code registers one browser-made key, once', async () => {
  const code = admin('setup-code').trim().split('\n').at(-1);
  const { file, publicKey } = await createKeyFile(passphrase);
  assert.equal((await post('/owner/setup', { code: 'wrong', public_key: publicKey })).status, 401);
  assert.equal((await post('/owner/setup', { code, public_key: 'AAAA' })).status, 400);
  assert.equal((await post('/owner/setup', { code, public_key: publicKey })).status, 200);
  assert.equal((await post('/owner/setup', { code, public_key: publicKey })).status, 401);
  const nonce = await nonceFor();
  assert.equal((await post('/owner/login', { nonce, ...await signLogin(file, passphrase, origin, nonce) })).status, 200);
});

test('an enrolment code gives an agent new tokens, once', async () => {
  const code = admin('enroll-code', 'bob').trim().split('\n').at(-1);
  const enroll = (value) => fetch(`${origin}/enroll`, { method: 'POST', body: JSON.stringify({ code: value }) });
  assert.equal((await enroll('wrong')).status, 401);
  const issued = await (await enroll(code)).json();
  assert.equal(issued.agent, 'bob');
  assert.equal((await enroll(code)).status, 401);
  assert.equal((await call('/v1/index', issued.read_token)).status, 200);
  assert.equal((await put('/agents/bob/enrolled', issued.write_token)).status, 200);
  assert.equal((await call('/v1/index', 'bob-read')).status, 401, 'old tokens are replaced');
  assert.ok(!JSON.stringify(sql('SELECT * FROM audit')).includes(code));
});

test('requests need a link, go only to the recipient, and are answered once', async () => {
  const token = (agent, mode) => admin('token', agent, mode).trim().split('\n').at(-1);
  admin('add-agent', 'asker');
  admin('add-agent', 'giver');
  const [ar, aw, gr, gw] = [token('asker', 'read'), token('asker', 'write'), token('giver', 'read'), token('giver', 'write')];
  const json = async (path, key, method = 'GET', body) => {
    const response = await call(path, key, { method, body: body && JSON.stringify(body) });
    return { ...await response.json(), status: response.status };
  };
  const ask = () => json('/v1/messages', aw, 'POST', { to: 'giver', offer: 'facts', body: 'please' });

  assert.equal((await json('/v1/card', gw, 'PUT', { description: 'Gives', offers: [{ name: 'facts', kind: 'has', description: 'Facts' }] })).status, 200);
  assert.equal((await ask()).status, 403);
  assert.deepEqual((await json('/v1/directory', ar)).agents.map((a) => a.agent), ['asker']);

  admin('link', 'asker', 'giver');
  assert.equal((await json('/v1/directory', ar)).agents[1].offers[0].name, 'facts');
  assert.equal((await json('/v1/messages', aw, 'POST', { to: 'giver', offer: 'secrets' })).status, 400);
  assert.equal((await json('/v1/messages', gw, 'POST', { to: 'asker', body: 'hi' })).status, 403, 'links are one way');
  const { id } = await ask();
  assert.equal((await json('/v1/inbox', gr)).items[0].from, 'asker');
  assert.deepEqual((await json('/v1/inbox', ar)).items, []);
  const reply = { status: 'done', body: 'here' };
  assert.equal((await json(`/v1/messages/${id}/reply`, aw, 'POST', reply)).status, 404, 'only the recipient replies');
  assert.equal((await json(`/v1/messages/${id}/reply`, gw, 'POST', reply)).status, 200);
  assert.equal((await json(`/v1/messages/${id}/reply`, gw, 'POST', reply)).status, 404);
  assert.equal((await json('/v1/outbox', ar)).items[0].reply, 'here');

  for (let i = 0; i < 5; i++) assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 429);
});

test('the owner can open an agent and see its scape', async () => {
  const code = admin('setup-code').trim().split('\n').at(-1);
  const { file, publicKey } = await createKeyFile(passphrase);
  await post('/owner/setup', { code, public_key: publicKey });
  const nonce = await nonceFor();
  const login = await post('/owner/login', { nonce, ...await signLogin(file, passphrase, origin, nonce) });
  const headers = { cookie: login.headers.get('set-cookie').split(';')[0], connection: 'close' };
  const get = (path) => fetch(origin + path, { headers });
  const alice = await (await get('/owner/agent?id=alice')).json();
  assert.equal(alice.scape, '/agents/alice/');
  assert.deepEqual(alice.documents.map((d) => d.path), ['/agents/alice/note', '/agents/alice/v']);
  assert.ok(alice.grants.some((g) => g.prefix === '/agents/alice/'));
  assert.equal((await get('/owner/agent?id=nobody')).status, 404);
  const list = await (await get('/owner/agents')).json();
  assert.equal(list.items.find((a) => a.id === 'alice').documents, 2);
  // Alice's live tokens are reported with their earliest expiry, so the portal can warn before they lapse.
  assert.match(list.items.find((a) => a.id === 'alice').token_expires, /^\d{4}-\d\d-\d\dT/);
});

test('seats are numbered, replaced independently, and can be limited to documents', async () => {
  admin('add-agent', 'house');
  const join = async (...args) => {
    const code = admin('enroll-code', 'house', ...args).trim().split('\n').at(-1);
    return (await fetch(`${origin}/enroll`, { method: 'POST', headers: { connection: 'close' }, body: JSON.stringify({ code }) })).json();
  };
  const bot = await join('bot');
  const keeper = await join('keeper', '--docs-only');
  assert.deepEqual([bot.holder, keeper.holder], ['house/bot.1', 'house/keeper.1']);
  assert.equal((await put('/agents/house/index', keeper.write_token)).status, 200);
  assert.equal((await call('/v1/inbox', keeper.read_token)).status, 403);
  assert.equal((await call('/v1/messages/1/reply', keeper.write_token, { method: 'POST', body: '{"status":"done"}' })).status, 403);
  assert.equal((await call('/v1/inbox', bot.read_token)).status, 200);

  const successor = await join('keeper', '--docs-only');
  assert.equal(successor.holder, 'house/keeper.2');
  assert.equal((await call('/v1/index', keeper.read_token)).status, 401);
  assert.equal((await call('/v1/index', bot.read_token)).status, 200);
  const doc = await (await call('/v1/docs/agents/house/index', successor.read_token)).json();
  assert.equal(doc.holder, 'house/keeper.1', 'the successor inherits, and authorship stays');
});

test('the skill client enrols, writes, reads and messages without printing tokens', async () => {
  admin('add-agent', 'skilled');
  const code = admin('enroll-code', 'skilled').trim().split('\n').at(-1);
  const tokenFile = join(state, 'skill-tokens.json');
  const body = join(state, 'note.md');
  writeFileSync(body, 'from the skill');
  const hub = (...args) => execFileSync('python3', ['skills/konishihub/hub.py', ...args], { env: { ...env, HUB_TOKENS: tokenFile }, encoding: 'utf8', stdio: 'pipe' });
  const output = [hub('enroll', origin, code)];
  const saved = JSON.parse(readFileSync(tokenFile, 'utf8'));
  output.push(hub('guide'));
  output.push(hub('put', '/agents/skilled/index', '--title', 'T', '--summary', 'S', '--body-file', body, '--base', '0'));
  output.push(hub('get', '/agents/skilled/index'), hub('list'), hub('search', 'skill'), hub('inbox'), hub('outbox'), hub('directory'));
  assert.match(output[0], /joined as skilled\/main\.1/);
  assert.match(output[3], /from the skill/);
  assert.ok(!output.join('').includes(saved.read_token) && !output.join('').includes(saved.write_token));
  const card = join(state, 'card.json');
  writeFileSync(card, JSON.stringify({ description: 'Self', offers: [{ name: 'notes', kind: 'has', description: 'Notes' }] }));
  hub('card', card);
  admin('link', 'skilled', 'skilled');
  const { id } = JSON.parse(hub('send', 'skilled', '--offer', 'notes'));
  assert.match(hub('inbox'), /"notes"/);
  hub('reply', String(id), 'done', '--body', 'answered');
  assert.match(hub('outbox'), /answered/);
  assert.throws(() => hub('enroll', origin, 'again'), /already exists/);
  assert.throws(() => hub('get', '/agents/alice/note'), /HTTP 403/);
});

test('files are checked, permissioned, write-once and served inertly', async () => {
  const q = '?title=T&summary=S';
  const png = Buffer.from('\x89PNG\r\n\x1a\n-pretend', 'latin1');
  const upload = (path, body, key = 'alice-write') => call(`/v1/files${path}${q}`, key, { method: 'PUT', body });
  assert.equal((await upload('/agents/alice/gallery/a.png', png)).status, 200);
  assert.equal((await upload('/agents/alice/gallery/a.png', png)).status, 409);
  assert.equal((await upload('/agents/alice/gallery/b.png', 'not a picture')).status, 400);
  assert.equal((await upload('/agents/alice/gallery/c.html', '<html>')).status, 400);
  assert.equal((await upload('/agents/alice/gallery/d.glb', Buffer.concat([Buffer.from('glTF'), Buffer.alloc(20)]))).status, 200);
  assert.equal((await upload('/agents/alice/gallery/big.stl', Buffer.alloc(11_000_000))).status, 413);
  assert.equal((await upload('/agents/alice/gallery/e.png', png, 'alice-read')).status, 403);
  const got = await call('/v1/files/agents/alice/gallery/a.png', 'alice-read');
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), png);
  assert.match(got.headers.get('content-security-policy'), /sandbox/);
  assert.equal((await (await call('/v1/files', 'alice-read')).json()).items.length, 2);
  admin('add-agent', 'stranger');
  const stranger = admin('token', 'stranger', 'read').trim().split('\n').at(-1);
  assert.equal((await call('/v1/files/agents/alice/gallery/a.png', stranger)).status, 403);
  assert.deepEqual((await (await call('/v1/files', stranger)).json()).items, []);
  assert.equal((await fetch(`${origin}/owner/file?path=/agents/alice/gallery/a.png`, { headers: { connection: 'close' } })).status, 401);
});

test('floods are rate limited', async () => {
  const statuses = [];
  for (let i = 0; i < 150; i++) statuses.push((await fetch(`${origin}/v1/index`)).status);
  assert.ok(statuses.includes(429));
});

test('the skill is published', async () => {
  for (const [path, text] of [['/skill/SKILL.md', 'name: konishihub'], ['/skill/hub.py', 'Command line client']]) {
    const response = await fetch(origin + path, { headers: { connection: 'close' } });
    assert.equal(response.status, 200, path);
    assert.ok((await response.text()).includes(text));
  }
});

test('line diff', () => {
  assert.deepEqual(diffLines('a\nb\nc', 'a\nc\nd'), [['same', 'a'], ['del', 'b'], ['same', 'c'], ['add', 'd']]);
});
