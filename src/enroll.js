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
    "DELETE FROM enroll_codes WHERE hash = ?1 AND julianday(expires_at) > julianday('now') RETURNING agent_id",
  ).bind(await sha256(String(body?.code))).first();
  const agent = used && await db.prepare('SELECT id FROM agents WHERE id = ?1 AND revoked_at IS NULL').bind(used.agent_id).first();
  if (!agent) throw new HttpError(401, 'enrolment code is wrong, used or expired');
  entry.agent = agent.id;

  const expires = new Date(Date.now() + DAYS * 86_400_000).toISOString();
  const tokens = { read: newToken('read'), write: newToken('write') };
  const insert = db.prepare('INSERT INTO tokens (hash, agent_id, mode, expires_at) VALUES (?1, ?2, ?3, ?4)');
  await db.batch([
    // Enrolling replaces any tokens the agent had.
    db.prepare("UPDATE tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE agent_id = ?1 AND revoked_at IS NULL").bind(agent.id),
    insert.bind(await sha256(tokens.read), agent.id, 'read', expires),
    insert.bind(await sha256(tokens.write), agent.id, 'write', expires),
  ]);
  return respond({ agent: agent.id, read_token: tokens.read, write_token: tokens.write, expires_at: expires });
}
