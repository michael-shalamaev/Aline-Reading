// reports.js — rows for the talk sheet wait here (table "reports") and are handed to the
// talk bridge in order, in the background: right after a session ends, and every 5 minutes.
// If Google does not answer, they are tried again later, with growing pauses (spec ch. 10).

import { clock } from './util.js';
import { bridgeCall } from './bridge.js';

const BATCH = 10;
const SEND_TIMEOUT_MS = 25000;
const CLAIM_MS = 120000; // a batch being sent is not picked up by a second request meanwhile

export async function report(env, item) {
  await env.DB.prepare('INSERT INTO reports (item) VALUES (?)').bind(JSON.stringify({ ...item, at: clock.now() })).run();
}

export function reportStmt(env, item) {
  return env.DB.prepare('INSERT INTO reports (item) VALUES (?)').bind(JSON.stringify({ ...item, at: clock.now() }));
}

/** Sends what is due. Returns { sent, failed }. Safe to call from any request (claims rows first). */
export async function flushReports(env) {
  if (!env.BRIDGE_URL) return { sent: 0, failed: 0 };
  const now = clock.now();
  const claimed = await env.DB.prepare(
    'UPDATE reports SET next_at = ? WHERE id IN (SELECT id FROM reports WHERE next_at <= ? ORDER BY id LIMIT ?) RETURNING id, item, tries'
  ).bind(now + CLAIM_MS, now, BATCH).all();
  const rows = (claimed.results || []).sort((a, b) => a.id - b.id);
  if (!rows.length) return { sent: 0, failed: 0 };
  const items = rows.map((r) => ({ ...JSON.parse(r.item), id: r.id }));
  let data;
  try {
    data = await bridgeCall(env, 'talkReport', { items }, SEND_TIMEOUT_MS);
  } catch (e) {
    await retryLater(env, rows, now, e.message);
    return { sent: 0, failed: rows.length };
  }
  // The bridge answers per row: a row it could not write is kept, with its error, and tried again.
  const byId = new Map(((data && data.results) || []).map((x) => [x.id, x]));
  const done = rows.filter((r) => { const x = byId.get(r.id); return !x || x.ok; });
  const failed = rows.filter((r) => { const x = byId.get(r.id); return x && !x.ok; });
  const stmts = done.map((r) => env.DB.prepare('DELETE FROM reports WHERE id = ?').bind(r.id));
  for (const r of failed) stmts.push(retryStmt(env, r, now, byId.get(r.id).error || 'failed in the sheet'));
  if (stmts.length) await env.DB.batch(stmts);
  return { sent: done.length, failed: failed.length };
}

function retryStmt(env, r, now, error) {
  return env.DB.prepare('UPDATE reports SET tries = tries + 1, next_at = ?, last_error = ? WHERE id = ?')
    .bind(now + Math.min(30 * 60000, 30000 * 2 ** r.tries), String(error).slice(0, 300), r.id);
}

async function retryLater(env, rows, now, error) {
  await env.DB.batch(rows.map((r) => retryStmt(env, r, now, error)));
}

export async function pendingReports(env) {
  const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM reports').first();
  return r.n;
}
