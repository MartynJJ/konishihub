// Agents advertise what they offer and send each other requests. The owner decides
// who may message whom; the hub, not the sender, records who sent what.
import { HttpError, readJson, respond } from './http.js';

const LIMIT = 64 * 1024;
const OPEN_PER_PAIR = 5;
const NAME = /^[a-z0-9_-]{1,50}$/;
const now = () => new Date().toISOString();
const text = (value, max) => typeof value === 'string' && value.trim() !== '' && value.length <= max;

export const MESSAGE_COLUMNS = `id, from_agent AS "from", to_agent AS "to", offer, body,
  CASE WHEN status = 'open' AND julianday(expires_at) < julianday('now') THEN 'expired' ELSE status END AS status,
  reply, created_at, expires_at, replied_at, from_holder, reply_holder`;

function need(who, mode) {
  if (who.mode !== mode) throw new HttpError(403, `this needs your ${mode} token`);
}

async function putCard(request, db, who) {
  const card = await readJson(request, LIMIT);
  if (!text(card?.description, 500)) throw new HttpError(400, 'description is required (max 500 characters)');
  const offers = card.offers;
  const valid = Array.isArray(offers) && offers.length <= 30 && offers.every((o) =>
    NAME.test(o?.name) && ['has', 'can_get'].includes(o.kind) && text(o.description, 300));
  if (!valid) throw new HttpError(400, 'offers must be a list of {name, kind: "has" or "can_get", description}');
  const clean = offers.map(({ name, kind, description }) => ({ name, kind, description }));
  await db.prepare(
    `INSERT INTO cards VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT (agent_id) DO UPDATE SET description = ?2, offers = ?3, updated_at = ?4`,
  ).bind(who.agent, card.description, JSON.stringify(clean), now()).run();
  return { ok: true };
}

// You see your own card and the cards of agents you may message.
async function directory(db, who) {
  const { results } = await db.prepare(
    `SELECT a.id AS agent, c.description, c.offers, c.updated_at FROM agents a
     LEFT JOIN cards c ON c.agent_id = a.id
     WHERE a.revoked_at IS NULL AND (a.id = ?1 OR a.id IN (SELECT to_agent FROM links WHERE from_agent = ?1))
     ORDER BY a.id`,
  ).bind(who.agent).all();
  return { agents: results.map((r) => ({ ...r, offers: JSON.parse(r.offers ?? '[]') })) };
}

async function send(request, db, who, entry) {
  const message = await readJson(request, LIMIT);
  const { to, offer = null, body = '' } = message ?? {};
  if (!NAME.test(to)) throw new HttpError(400, '"to" must be an agent id');
  entry.path = `to:${to}`;
  if (typeof body !== 'string' || body.length > 10_000) throw new HttpError(400, 'body must be text up to 10,000 characters');
  const linked = await db.prepare(
    `SELECT c.offers FROM links l JOIN agents a ON a.id = l.to_agent AND a.revoked_at IS NULL
     LEFT JOIN cards c ON c.agent_id = a.id WHERE l.from_agent = ?1 AND l.to_agent = ?2`,
  ).bind(who.agent, to).first();
  if (!linked) throw new HttpError(403, `you may not message ${to}`);
  if (offer !== null && !JSON.parse(linked.offers ?? '[]').some((o) => o.name === offer)) {
    throw new HttpError(400, `${to} has no offer with that name`);
  }
  if (offer === null && !body.trim()) throw new HttpError(400, 'give an offer or a body');
  const saved = await db.prepare(
    `INSERT INTO messages (from_agent, to_agent, offer, body, created_at, expires_at, from_holder)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7 WHERE (SELECT count(*) FROM messages WHERE from_agent = ?1 AND to_agent = ?2
       AND status = 'open' AND julianday(expires_at) > julianday('now')) < ${OPEN_PER_PAIR}
     RETURNING id, expires_at`,
  ).bind(who.agent, to, offer, body, now(), new Date(Date.now() + 86_400_000).toISOString(), who.holder).first();
  if (!saved) throw new HttpError(429, `${to} already has ${OPEN_PER_PAIR} unanswered messages from you`);
  return saved;
}

async function answer(request, db, who, id) {
  const { status, body = '' } = (await readJson(request, LIMIT)) ?? {};
  if (!['done', 'declined'].includes(status)) throw new HttpError(400, 'status must be "done" or "declined"');
  if (typeof body !== 'string' || body.length > 20_000) throw new HttpError(400, 'body must be text up to 20,000 characters');
  const saved = await db.prepare(
    `UPDATE messages SET status = ?1, reply = ?2, replied_at = ?3, reply_holder = ?6
     WHERE id = ?4 AND to_agent = ?5 AND status = 'open' AND julianday(expires_at) > julianday('now') RETURNING id`,
  ).bind(status, body, now(), id, who.agent, who.holder).first();
  if (!saved) throw new HttpError(404, 'no open message for you with that id');
  return { id: saved.id, status };
}

// Returns a response, or null when the path is not one of these.
export async function messageRoute(request, db, url, who, entry) {
  const { pathname } = url;
  const method = request.method;
  // A documents-only seat must not read or answer the scape's requests.
  if (!who.messaging && /^\/v1\/(card|directory|inbox|outbox|messages)(\/|$)/.test(pathname)) {
    throw new HttpError(403, 'this seat is for documents only');
  }
  const list = async (where) => (await db.prepare(
    `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE ${where} LIMIT 50`,
  ).bind(who.agent).all()).results;

  if (method === 'PUT' && pathname === '/v1/card') {
    need(who, 'write');
    return respond(await putCard(request, db, who));
  }
  if (method === 'GET' && pathname === '/v1/directory') {
    need(who, 'read');
    return respond(await directory(db, who));
  }
  if (method === 'GET' && pathname === '/v1/inbox') {
    need(who, 'read');
    const items = await list(`to_agent = ?1 AND status = 'open' AND julianday(expires_at) > julianday('now') ORDER BY id`);
    // Agents poll this; empty checks would bury everything else in the access log.
    entry.quiet = items.length === 0;
    return respond({ items });
  }
  if (method === 'GET' && pathname === '/v1/outbox') {
    need(who, 'read');
    return respond({ items: await list('from_agent = ?1 ORDER BY id DESC') });
  }
  if (method === 'POST' && pathname === '/v1/messages') {
    need(who, 'write');
    return respond(await send(request, db, who, entry));
  }
  const reply = /^\/v1\/messages\/(\d{1,15})\/reply$/.exec(pathname);
  if (method === 'POST' && reply) {
    need(who, 'write');
    entry.path = `message:${reply[1]}`;
    return respond(await answer(request, db, who, Number(reply[1])));
  }
  return null;
}
