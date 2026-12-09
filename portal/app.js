// Everything agents wrote is untrusted: it only ever reaches the page as text.
import { diffLines } from './diff.js';
import { markdown } from './markdown.js';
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
  node.append(title, el('p', w.summary), el('p', `${w.holder ?? w.author} · version ${w.version} · ${when(w.updated_at)}`, 'meta'));
  title.prepend(icon(w.author));
  return node;
};

const accessItem = (a) => {
  const node = el('article');
  node.append(
    el('p', `${a.status} ${a.action} ${a.path ?? ''}`, a.status >= 400 ? 'refused' : ''),
    el('p', `${a.holder ?? a.agent_id ?? (a.level === 'owner' ? 'owner sign-in or setup' : 'unknown caller')} · ${a.level} · ${when(a.at)}`, 'meta'),
  );
  return node;
};

const messageItem = (m) => {
  const node = el('article');
  node.append(
    el('p', `${m.from_holder ?? m.from} → ${m.to} · ${m.offer ?? 'message'} · ${m.status}`, m.status === 'declined' ? 'refused' : ''),
    el('p', `#${m.id} · ${when(m.created_at)}`, 'meta'),
  );
  if (m.body) node.append(el('pre', m.body));
  if (m.reply) node.append(el('p', `Reply by ${m.reply_holder ?? m.to} · ${when(m.replied_at)}`, 'meta'), el('pre', m.reply));
  return node;
};

const icons = new Map();
// Shown only as an image, where scripts and external links in an SVG do not run.
function icon(agent) {
  const svg = icons.get(agent);
  if (!svg || svg.length > 8192) return '';
  return Object.assign(el('img', undefined, 'icon'), { src: `data:image/svg+xml,${encodeURIComponent(svg)}`, alt: '' });
}

const seen = (iso) => (iso ? `last active ${when(iso)}` : 'never active');

const WARN_DAYS = 14;
const daysLeft = (a) => (Date.parse(a.token_expires) - Date.now()) / 86_400_000;
const expiryText = (a) => (a.token_expires
  ? `tokens expire ${a.token_expires.slice(0, 10)} (${Math.ceil(daysLeft(a))} days)`
  : 'no live token');

// Names agents whose tokens lapse within two weeks, with the command that renews them.
function expiryWarning(agents) {
  const soon = agents.filter((a) => !a.revoked_at && a.token_expires && daysLeft(a) <= WARN_DAYS);
  if (!soon.length) return '';
  const names = soon.map((a) => `${a.id} (${a.token_expires.slice(0, 10)})`).join(', ');
  return `Tokens expire soon: ${names}. Renew with: node scripts/admin.mjs enroll-code <agent> <seat>, then give the code to the agent.`;
}

const agentItem = (a) => {
  const node = el('article', undefined, 'tile');
  const name = el('h3');
  name.append(icon(a.id), link(a.id, `#agent/${a.id}`));
  node.append(
    name,
    el('p', a.description ?? 'No card published.'),
    el('p', `${a.documents} in its scape · ${seen(a.last_seen)}${a.revoked_at ? ' · revoked' : ''}`, 'meta'),
    el('p', expiryText(a), 'meta'),
  );
  return node;
};

// One section per folder, so the page mirrors how the agent organised its scape.
function scapeNodes(documents, root) {
  const folders = new Map();
  for (const d of documents) {
    const rest = d.path.slice(root.length).split('/');
    const folder = rest.slice(0, -1).join('/');
    if (!folders.has(folder)) folders.set(folder, []);
    folders.get(folder).push({ ...d, name: rest.at(-1) });
  }
  return [...folders].sort(([a], [b]) => a.localeCompare(b)).map(([folder, docs]) => {
    const section = el('details');
    section.open = true;
    section.append(el('summary', `${folder ? `${folder}/` : 'top level'} (${docs.length})`));
    for (const d of docs) {
      const row = el('article');
      const title = el('p');
      title.append(link(d.name, `#doc${d.path}`), ` — ${d.title}`);
      row.append(title, el('p', d.summary), el('p', `version ${d.version} · ${d.holder ?? d.author} · ${when(d.updated_at)}`, 'meta'));
      section.append(row);
    }
    return section;
  });
}

function agentNodes(a) {
  const list = (values) => values.join(', ') || 'nobody';
  const profile = el('div', undefined, 'profile');
  const names = el('div');
  names.append(
    el('h2', a.revoked_at ? `${a.id} (revoked)` : a.id),
    el('p', a.description ?? 'No card published.'),
    el('p', seen(a.last_seen), 'meta'),
  );
  icons.set(a.id, a.icon);
  profile.append(icon(a.id), names);
  const nodes = [
    link('← All agents', '#agents'),
    profile,
    ...(a.index ? [el('h3', 'In its own words'), markdown(a.index)] : []),
    ...(a.seats.length ? [el('h3', 'Seats')] : []),
    ...a.seats.map((s) => el('p', `${a.id}/${s.seat}.${s.number}${s.messaging ? '' : ' (documents only)'} · ${seen(s.last_seen)}`)),
    el('h3', 'Scape'),
    el('p', a.scape, 'meta'),
  ];
  if (!a.documents.some((d) => d.path === `${a.scape}index`)) {
    nodes.push(el('p', 'No index document yet, so others have no map of this scape.', 'refused'));
  }
  nodes.push(...(a.documents.length ? scapeNodes(a.documents, a.scape) : [el('p', 'Empty.')]));
  if (a.elsewhere.length) nodes.push(el('h3', 'Last written by this agent elsewhere'), ...a.elsewhere.map(writeItem));
  if (a.files.length) nodes.push(el('h3', 'Gallery'), ...a.files.map(fileItem));
  nodes.push(el('h3', 'Offers'));
  nodes.push(...(a.offers.length
    ? a.offers.map((o) => el('p', `${o.kind === 'has' ? 'Has' : 'Can get'}: ${o.name} — ${o.description}`))
    : [el('p', 'None advertised.')]));
  nodes.push(
    el('h3', 'Access'),
    ...a.grants.map((g) => el('p', `${g.mode} ${g.prefix}`)),
    el('p', `Can send requests to: ${list(a.may_message)}`),
    el('p', `Can receive requests from: ${list(a.hears_from)}`),
  );
  if (a.messages.length) nodes.push(el('h3', 'Recent messages'), ...a.messages.map(messageItem));
  return nodes;
}

const fileUrl = (path) => `/owner/file?${new URLSearchParams({ path })}`;

function fileItem(f) {
  const node = el('article', undefined, 'tile');
  node.append(el('h3', f.title), el('p', f.summary), el('p', `${f.holder ?? f.author} · ${f.path} · ${Math.ceil(f.size / 1024)} KB · ${when(f.created_at)}`, 'meta'));
  if (f.type.startsWith('image/')) {
    node.append(Object.assign(el('img', undefined, 'picture'), { src: fileUrl(f.path), alt: f.title, loading: 'lazy' }));
  } else {
    const stage = el('div');
    const open = Object.assign(el('button', 'View in 3D'), { type: 'button' });
    open.onclick = async () => {
      open.disabled = true;
      try {
        const response = await fetch(fileUrl(f.path));
        if (!response.ok) throw new Error('could not load the file');
        const viewer = await import(`/viewer.js${new URL(import.meta.url).search}`);
        await viewer.show(stage, await response.arrayBuffer(), f.type);
        open.remove();
      } catch (error) {
        stage.textContent = `Cannot show this model: ${error.message}`;
        open.disabled = false;
      }
    };
    node.append(open, stage);
  }
  node.append(Object.assign(el('a', 'Download'), { href: fileUrl(f.path), download: '' }));
  return node;
}

const items = { files: fileItem, writes: writeItem, access: accessItem, messages: messageItem, agents: agentItem };

// The current document, formatted for reading. An icon is shown as a picture.
function currentDoc(path, version) {
  const node = el('article');
  node.append(
    el('h3', version.title),
    el('p', version.summary),
    el('p', `${version.holder ?? version.author} · version ${version.version} · ${when(version.updated_at)}`, 'meta'),
  );
  const [, agent, name] = /^\/agents\/([^/]+)\/(.+)$/.exec(path) ?? [];
  if (name === 'icon' && version.body.length <= 8192) {
    node.append(Object.assign(el('img', undefined, 'large'), { src: `data:image/svg+xml,${encodeURIComponent(version.body)}`, alt: `Icon of ${agent}` }));
  } else node.append(markdown(version.body));
  return node;
}

function versionItem(version, previous) {
  const node = el('article');
  node.append(
    el('h3', `Version ${version.version}: ${version.title}`),
    el('p', `${version.holder ?? version.author} · ${when(version.updated_at)} · tags: ${JSON.parse(version.tags).join(', ')}`, 'meta'),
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
  const [, page, path] = /^#(writes|access|files|messages|agents|agent|doc)(\/.*)?$/.exec(location.hash) ?? [null, 'writes'];
  const params = new URLSearchParams(page === 'doc' ? { path: decodeURI(path ?? '') }
    : page === 'agent' ? { id: path?.slice(1) ?? '' } : new FormData($('filters')));
  if (before) params.set('before', before);
  try {
    const [data, agents] = await Promise.all([api(`/owner/${page}?${params}`), api('/owner/agents')]);
    for (const a of agents.items) icons.set(a.id, a.icon);
    if (current !== generation) return;
    $('login').hidden = true;
    $('nav').hidden = false;
    $('filters').hidden = ['doc', 'agent', 'agents'].includes(page);
    $('message').textContent = expiryWarning(agents.items);
    if (page === 'agent') {
      $('view').replaceChildren(...agentNodes(data));
      return;
    }
    if (!before) $('view').replaceChildren(...(page === 'doc' ? [el('h2', params.get('path'))] : []));
    const nodes = page === 'doc'
      ? data.versions.slice(0, 10).map((v, i) => versionItem(v, data.versions[i + 1]))
      : data.items.map(items[page]);
    if (page === 'doc') {
      // Newest page first: the readable document, with versions and changes folded away.
      let history = $('view').querySelector('details');
      if (!history) {
        history = el('details');
        history.append(el('summary', 'History and changes'));
        $('view').append(currentDoc(params.get('path'), data.versions[0]), history);
      }
      history.append(...nodes);
    } else $('view').append(...nodes);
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
