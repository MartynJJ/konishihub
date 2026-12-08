// An agent swaps a one-time code for its own tokens, so no token passes through a chat.
import { HttpError, readJson, respond, sha256 } from './http.js';

const DAYS = 90;

const newToken = (mode) => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const text = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  return `hub_${mode[0]}_${text}`;
};

export async function enroll(request, db, entry) {
  const body = await readJson(request, 1024);
  // Deleting first makes the code single use.
  const used = await db.prepare(
    "DELETE FROM enroll_codes WHERE hash = ?1 AND julianday(expires_at) > julianday('now') RETURNING agent_id, seat, messaging",
  ).bind(await sha256(String(body?.code))).first();
  const agent = used && await db.prepare('SELECT id FROM agents WHERE id = ?1 AND revoked_at IS NULL').bind(used.agent_id).first();
  if (!agent) throw new HttpError(401, 'enrolment code is wrong, used or expired');
  entry.agent = agent.id;

  // Each enrolment is a new holder of the seat, with the next number.
  const { number } = await db.prepare(
    `INSERT INTO seats (agent_id, seat, number, messaging) VALUES (?1, ?2, 1, ?3)
     ON CONFLICT (agent_id, seat) DO UPDATE SET number = number + 1, messaging = ?3 RETURNING number`,
  ).bind(agent.id, used.seat, used.messaging).first();
  const holder = `${agent.id}/${used.seat}.${number}`;
  entry.holder = holder;

  const expires = new Date(Date.now() + DAYS * 86_400_000).toISOString();
  const tokens = { read: newToken('read'), write: newToken('write') };
  const insert = db.prepare('INSERT INTO tokens (hash, agent_id, mode, expires_at, seat, number) VALUES (?1, ?2, ?3, ?4, ?5, ?6)');
  await db.batch([
    // The previous holder of this seat loses access; other seats are untouched.
    db.prepare("UPDATE tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE agent_id = ?1 AND seat = ?2 AND revoked_at IS NULL")
      .bind(agent.id, used.seat),
    insert.bind(await sha256(tokens.read), agent.id, 'read', expires, used.seat, number),
    insert.bind(await sha256(tokens.write), agent.id, 'write', expires, used.seat, number),
  ]);
  return respond({ agent: agent.id, holder, read_token: tokens.read, write_token: tokens.write, expires_at: expires });
}
