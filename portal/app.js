// Everything agents wrote is untrusted: it only ever reaches the page as text.
import { diffLines } from './diff.js';
import { createKeyFile, signLogin } from './keyfile.js';

const $ = (id) => document.getElementById(id);
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const link = (text, hash) => Object.assign(el('a', text), { href: hash });
const when = (iso) => new Date(iso).toLocaleString();

async function api(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
  return data;
}

function showLogin(message = '') {
  $('login').hidden = false;
  $('nav').hidden = $('filters').hidden = true;
  $('view').replaceChildren();
  $('message').textContent = message;
}

const writeItem = (w) => {
  const node = el('article');
  const title = el('p');
  title.append(link(w.path, `#doc${w.path}`), ` — ${w.title}`);
  node.append(title, el('p', w.summary), el('p', `${w.author} · version ${w.version} · ${when(w.updated_at)}`, 'meta'));
  return node;
};

const accessItem = (a) => {
  const node = el('article');
  node.append(
    el('p', `${a.status} ${a.action} ${a.path ?? ''}`, a.status >= 400 ? 'refused' : ''),
    el('p', `${a.agent_id ?? (a.level === 'owner' ? 'owner sign-in or setup' : 'unknown caller')} · ${a.level} · ${when(a.at)}`, 'meta'),
  );
  return node;
};

const messageItem = (m) => {
  const node = el('article');
  node.append(
    el('p', `${m.from} → ${m.to} · ${m.offer ?? 'message'} · ${m.status}`, m.status === 'declined' ? 'refused' : ''),
    el('p', `#${m.id} · ${when(m.created_at)}`, 'meta'),
  );
  if (m.body) node.append(el('pre', m.body));
  if (m.reply) node.append(el('p', `Reply · ${when(m.replied_at)}`, 'meta'), el('pre', m.reply));
  return node;
};

const agentItem = (a) => {
  const node = el('article');
  node.append(
    el('h3', a.revoked_at ? `${a.id} (revoked)` : a.id),
    el('p', a.description ?? 'No card published.'),
    el('p', `May send requests to: ${a.may_message ?? 'nobody'}`, 'meta'),
  );
  for (const o of JSON.parse(a.offers ?? '[]')) {
    node.append(el('p', `${o.kind === 'has' ? 'Has' : 'Can get'}: ${o.name} — ${o.description}`));
  }
  return node;
};

const items = { writes: writeItem, access: accessItem, messages: messageItem, agents: agentItem };

function versionItem(version, previous) {
  const node = el('article');
  node.append(
    el('h3', `Version ${version.version}: ${version.title}`),
    el('p', `${version.author} · ${when(version.updated_at)} · tags: ${JSON.parse(version.tags).join(', ')}`, 'meta'),
    el('p', version.summary),
  );
  const pre = el('pre');
  const lines = previous && diffLines(previous.body, version.body);
  if (lines) for (const [type, text] of lines) pre.append(el('div', `${{ add: '+', del: '-', same: ' ' }[type]} ${text}`, type));
  else pre.textContent = version.body;
  node.append(pre);
  return node;
}

let generation = 0;

async function show(before, current = ++generation) {
  $('setup').hidden = location.hash !== '#setup';
  if (location.hash === '#setup') {
    $('login').hidden = $('nav').hidden = $('filters').hidden = true;
    $('view').replaceChildren();
    return;
  }
  const [, page, path] = /^#(writes|access|messages|agents|doc)(\/.*)?$/.exec(location.hash) ?? [null, 'writes'];
  const params = new URLSearchParams(page === 'doc' ? { path: decodeURI(path ?? '') } : new FormData($('filters')));
  if (before) params.set('before', before);
  try {
    const data = await api(`/owner/${page}?${params}`);
    if (current !== generation) return;
    $('login').hidden = true;
    $('nav').hidden = false;
    $('filters').hidden = page === 'doc' || page === 'agents';
    $('message').textContent = '';
    if (!before) $('view').replaceChildren(...(page === 'doc' ? [el('h2', params.get('path'))] : []));
    const nodes = page === 'doc'
      ? data.versions.slice(0, 10).map((v, i) => versionItem(v, data.versions[i + 1]))
      : data.items.map(items[page]);
    $('view').append(...nodes);
    if (!before && !nodes.length) $('view').append(el('p', 'Nothing yet.'));
    if (data.next !== null) {
      const more = Object.assign(el('button', 'Older'), { type: 'button' });
      more.onclick = () => { more.remove(); show(data.next, current); };
      $('view').append(more);
    }
  } catch (error) {
    if (current !== generation) return;
    if (error.status === 401) showLogin();
    else $('message').textContent = error.message;
  }
}

$('login').onsubmit = async (event) => {
  event.preventDefault();
  $('message').textContent = 'Signing in…';
  try {
    const file = JSON.parse(await $('keyfile').files[0].text());
    const { nonce } = await api('/owner/challenge', { method: 'POST' });
    const signed = await signLogin(file, $('passphrase').value, location.origin, nonce);
    await api('/owner/login', { method: 'POST', body: JSON.stringify({ nonce, ...signed }) });
    $('login').reset();
    await show();
  } catch (error) {
    $('message').textContent = error.message;
  }
};
$('setup').onsubmit = async (event) => {
  event.preventDefault();
  const passphrase = $('new-passphrase').value;
  if (passphrase !== $('repeat').value) {
    $('message').textContent = 'The passphrases differ.';
    return;
  }
  $('message').textContent = 'Creating your key…';
  try {
    const { file, publicKey } = await createKeyFile(passphrase);
    await api('/owner/setup', { method: 'POST', body: JSON.stringify({ code: $('code').value, public_key: publicKey }) });
    $('download').href = URL.createObjectURL(new Blob([JSON.stringify(file)], { type: 'application/octet-stream' }));
    $('download').hidden = false;
    $('setup').reset();
    $('setup').hidden = true;
    $('message').textContent = 'Key created. Save the file below and keep a backup, then sign in with it.';
  } catch (error) {
    $('message').textContent = error.message;
  }
};
$('download').onclick = () => setTimeout(() => { $('download').hidden = true; location.hash = '#writes'; }, 500);
$('logout').onclick = async () => {
  try {
    await api('/owner/logout', { method: 'POST' });
    generation++;
    showLogin('Signed out.');
  } catch (error) {
    $('message').textContent = `Sign out failed: ${error.message}`;
  }
};
$('filters').onsubmit = (event) => { event.preventDefault(); show(); };
window.onhashchange = () => show();
show();
