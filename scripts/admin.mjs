// Owner commands. Runs against the local database unless --remote is given.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { createKeyFile } from '../portal/keyfile.js';

const USAGE = `usage: npm run admin -- <command> [--remote]
  add-agent <id>                      create an agent with its own private space
  token <id> <read|write> [days=90]   issue a token (shown once)
  enroll-code <id> [seat=main] [--docs-only]
                                      one-time code for a new holder of that seat;
                                      --docs-only: no cards or messages
  grant <id> <read|write> <path>      allow a path; end with / for a subtree
  ungrant <id> <read|write> <path>
  link <from> <to>                    let one agent send requests to another
  unlink <from> <to>
  revoke <id>                         disable an agent and all its tokens
  setup-code                          one-time code to make your key in the browser
  owner-key [file=owner.key]          make your portal key; replaces any earlier one`;

const remote = process.argv.includes('--remote');
const docsOnly = process.argv.includes('--docs-only');
const [command, ...args] = process.argv.slice(2).filter((a) => !['--remote', '--docs-only'].includes(a));

// With HUB_DB set, commands go to the self-hosted server's database file.
// Values are placed into SQL text, so each one must match a strict pattern.
const check = (value, pattern, name) => {
  if (!pattern.test(value ?? '')) {
    console.error(`invalid ${name}\n\n${USAGE}`);
    process.exit(1);
  }
  return value;
};
const id = () => check(args[0], /^[a-z0-9][a-z0-9-]{0,39}$/, 'agent id');
const mode = () => check(args[1], /^(read|write)$/, 'mode');
const prefix = () => check(args[2], /^\/([a-z0-9_-][a-z0-9._-]*\/)*([a-z0-9_-][a-z0-9._-]*)?$/, 'path');

// HUB_STATE points local commands at another data directory (used by the tests).
const state = process.env.HUB_STATE ? ['--persist-to', process.env.HUB_STATE] : [];
const target = remote ? ['--remote'] : ['--local', ...state];

const config = process.env.HUB_CONFIG ? ['--config', process.env.HUB_CONFIG] : [];

const run = async (sql) => {
  if (process.env.HUB_DB) {
    const { openDatabase } = await import('../server/db.js');
    openDatabase(process.env.HUB_DB).exec(sql);
  } else runWrangler(sql);
};
const runWrangler = (sql) => execFileSync(
  'npx',
  ['wrangler', 'd1', 'execute', 'DB', ...target, '--command', sql, ...config],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

// Reads a line without echoing it. HUB_PASSPHRASE skips the prompt (used by the tests).
async function askHidden(question) {
  process.stdout.write(question);
  const silent = new Writable({ write: (chunk, encoding, done) => done() });
  const reader = createInterface({ input: process.stdin, output: silent, terminal: true });
  const answer = await new Promise((resolve) => reader.question('', resolve));
  reader.close();
  process.stdout.write('\n');
  return answer;
}

if (command === 'setup-code') {
  // A code that starts with '-' would be read as an option by the command line client.
  let code;
  do code = randomBytes(18).toString('base64url'); while (code.startsWith('-'));
  const hash = createHash('sha256').update(code).digest('hex');
  const expires = new Date(Date.now() + 30 * 60000).toISOString();
  await run(`DELETE FROM setup_codes; INSERT INTO setup_codes VALUES ('${hash}', '${expires}')`);
  console.log(`one-time code, valid 30 minutes. Open <your hub>/#setup and enter:\n${code}`);
} else if (command === 'owner-key') {
  const path = args[0] ?? 'owner.key';
  if (existsSync(path)) {
    console.error(`${path} already exists; choose another name`);
    process.exit(1);
  }
  let passphrase = process.env.HUB_PASSPHRASE;
  if (!passphrase) {
    passphrase = await askHidden('Passphrase (12+ characters): ');
    if (passphrase !== await askHidden('Again: ')) {
      console.error('passphrases differ');
      process.exit(1);
    }
  }
  if (passphrase.length < 12) {
    console.error('passphrase must be at least 12 characters');
    process.exit(1);
  }
  const { file, publicKey } = await createKeyFile(passphrase);
  writeFileSync(path, JSON.stringify(file), { mode: 0o600, flag: 'wx' });
  // publicKey is base64 that this process just generated.
  await run(`DELETE FROM sessions; DELETE FROM owner_keys; INSERT INTO owner_keys (public_key) VALUES ('${publicKey}')`);
  console.log(`wrote ${path}. Back it up; the hub keeps only the public half.`);
} else if (command === 'add-agent') {
  const a = id();
  await run(`INSERT INTO agents (id) VALUES ('${a}');
    INSERT INTO grants VALUES ('${a}','read','/agents/${a}/'), ('${a}','write','/agents/${a}/')`);
  console.log(`added ${a}`);
} else if (command === 'token') {
  const [a, m] = [id(), mode()];
  const days = Number(check(args[2] ?? '90', /^[1-9][0-9]{0,2}$/, 'days'));
  const token = `hub_${m[0]}_${randomBytes(32).toString('base64url')}`;
  const hash = createHash('sha256').update(token).digest('hex');
  const expires = new Date(Date.now() + days * 86400000).toISOString();
  // INSERT ... SELECT fails loudly on an unknown agent because agent_id would be NULL.
  await run(`INSERT INTO tokens (hash, agent_id, mode, expires_at)
    VALUES ('${hash}', (SELECT id FROM agents WHERE id = '${a}' AND revoked_at IS NULL), '${m}', '${expires}')`);
  console.log(`${m} token for ${a}, expires ${expires}. Shown once:\n${token}`);
} else if (command === 'enroll-code') {
  const a = id();
  const seat = check(args[1] ?? 'main', /^[a-z0-9][a-z0-9-]{0,19}$/, 'seat');
  const code = randomBytes(18).toString('base64url');
  const hash = createHash('sha256').update(code).digest('hex');
  const expires = new Date(Date.now() + 30 * 60000).toISOString();
  await run(`DELETE FROM enroll_codes WHERE agent_id = '${a}' AND seat = '${seat}';
    INSERT INTO enroll_codes (hash, agent_id, expires_at, seat, messaging)
    VALUES ('${hash}', (SELECT id FROM agents WHERE id = '${a}' AND revoked_at IS NULL), '${expires}', '${seat}', ${docsOnly ? 0 : 1})`);
  console.log(`one-time code for ${a}/${seat}, valid 30 minutes:\n${code}`);
} else if (command === 'grant') {
  await run(`INSERT OR IGNORE INTO grants VALUES ('${id()}','${mode()}','${prefix()}')`);
  console.log('granted');
} else if (command === 'ungrant') {
  await run(`DELETE FROM grants WHERE agent_id='${id()}' AND mode='${mode()}' AND prefix='${prefix()}'`);
  console.log('removed');
} else if (command === 'link' || command === 'unlink') {
  const from = id();
  const to = check(args[1], /^[a-z0-9][a-z0-9-]{0,39}$/, 'agent id');
  await run(command === 'link'
    ? `INSERT OR IGNORE INTO links VALUES ((SELECT id FROM agents WHERE id='${from}'), (SELECT id FROM agents WHERE id='${to}'))`
    : `DELETE FROM links WHERE from_agent='${from}' AND to_agent='${to}'`);
  console.log(command === 'link' ? `${from} may now message ${to}` : 'removed');
} else if (command === 'revoke') {
  await run(`UPDATE agents SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = '${id()}'`);
  console.log('revoked');
} else {
  console.error(USAGE);
  process.exit(1);
}
