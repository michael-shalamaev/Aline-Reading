// store.js — the talk app's own D1 database ("talk", bound as DB). The source of truth for the
// learning state (spec ch. 10). Tables:
//   kv        short values with an expiry: settings cache, request counters
//   learner   one row per user: the learning state (JSON), with a version for safe updates
//   sessions  one row per session: its plan, and its result once ended
//   errors    the mistakes found in sessions (sentence, correction, structure)
//   reports   rows waiting to be mirrored to the talk sheet, with retries
//   transcripts  a session's transcript, only for users with keepTranscript, deleted after N days

import { clock } from './util.js';

let schemaReady = false;

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, until INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS learner (user TEXT PRIMARY KEY, state TEXT NOT NULL, version INTEGER NOT NULL, updated INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user TEXT NOT NULL, date TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, status TEXT NOT NULL, plan TEXT NOT NULL, result TEXT)',
  'CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user, date)',
  'CREATE TABLE IF NOT EXISTS errors (id INTEGER PRIMARY KEY AUTOINCREMENT, user TEXT NOT NULL, session TEXT NOT NULL, date TEXT NOT NULL, original TEXT, corrected TEXT, structure TEXT, self_corrected INTEGER)',
  'CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, item TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, last_error TEXT)',
  'CREATE TABLE IF NOT EXISTS transcripts (session TEXT PRIMARY KEY, user TEXT NOT NULL, key TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL, until INTEGER NOT NULL)'
];

export async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  schemaReady = true;
}

/** For tests: a fresh database needs the schema again. */
export function resetSchemaFlag() {
  schemaReady = false;
}

/* ---------- kv ---------- */

/** Adds one to a counter that lives until the given time, and returns the new count. */
export async function bump(db, key, until) {
  const row = await db.prepare(
    "INSERT INTO kv (k, v, until) VALUES (?, '1', ?) ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT) RETURNING v"
  ).bind(key, until).first();
  return Number(row.v);
}

export async function kvGet(db, key) {
  const row = await db.prepare('SELECT v FROM kv WHERE k = ? AND until >= ?').bind(key, clock.now()).first();
  return row ? JSON.parse(row.v) : null;
}

export async function kvPut(db, key, value, ttlSec) {
  await db.prepare('INSERT INTO kv (k, v, until) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, until = excluded.until')
    .bind(key, JSON.stringify(value), clock.now() + ttlSec * 1000).run();
}

/** Removes values that have expired, and transcripts past their days. */
export async function cleanup(db, now) {
  await db.batch([
    db.prepare('DELETE FROM kv WHERE until < ?').bind(now),
    db.prepare('DELETE FROM transcripts WHERE until < ?').bind(now)
  ]);
}

/* ---------- transcripts (spec 13: only when the user's keepTranscript is on) ---------- */

export async function saveTranscript(db, t) {
  await db.prepare('INSERT OR REPLACE INTO transcripts (session, user, key, text, created, until) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(t.session, t.user, t.key, t.text, clock.now(), t.until).run();
}

/** The transcript, if the key is right and it has not expired. */
export async function getTranscript(db, session, key) {
  const row = await db.prepare('SELECT * FROM transcripts WHERE session = ? AND until >= ?').bind(session, clock.now()).first();
  return row && row.key === key ? row : null;
}

/* ---------- learner ---------- */

/** { state, version } of a user, or null when they have never had a session. */
export async function getLearner(db, user) {
  const row = await db.prepare('SELECT state, version FROM learner WHERE user = ?').bind(user).first();
  return row ? { state: JSON.parse(row.state), version: row.version } : null;
}

/**
 * Saves the state only if nobody saved it since it was read (version). Returns true if saved.
 * Two sessions ending together cannot overwrite each other: the second one reads again and retries.
 */
export async function putLearner(db, user, state, version) {
  if (version === null) {
    const r = await db.prepare('INSERT OR IGNORE INTO learner (user, state, version, updated) VALUES (?, ?, 1, ?)')
      .bind(user, JSON.stringify(state), clock.now()).run();
    return r.meta.changes === 1;
  }
  const r = await db.prepare('UPDATE learner SET state = ?, version = version + 1, updated = ? WHERE user = ? AND version = ?')
    .bind(JSON.stringify(state), clock.now(), user, version).run();
  return r.meta.changes === 1;
}

/* ---------- sessions ---------- */

export async function addSession(db, s) {
  await db.prepare('INSERT INTO sessions (id, user, date, started, status, plan) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(s.id, s.user, s.date, s.started, 'started', JSON.stringify(s.plan)).run();
}

export async function getSession(db, id) {
  const row = await db.prepare('SELECT * FROM sessions WHERE id = ?').bind(id).first();
  if (!row) return null;
  return { ...row, plan: JSON.parse(row.plan), result: row.result ? JSON.parse(row.result) : null };
}

/** The most recent session of a user today that was started and not ended, if it is recent. */
export async function openSessionToday(db, user, date, sinceMs) {
  const row = await db.prepare(
    "SELECT id FROM sessions WHERE user = ? AND date = ? AND status = 'started' AND started >= ? ORDER BY started DESC LIMIT 1"
  ).bind(user, date, sinceMs).first();
  return row ? getSession(db, row.id) : null;
}

/** Marks a session as being ended. Returns false if it was already ended (or is being ended). */
export async function claimSession(db, id) {
  const r = await db.prepare("UPDATE sessions SET status = 'ending' WHERE id = ? AND status = 'started'").bind(id).run();
  return r.meta.changes === 1;
}

export async function finishSession(db, id, result, errors, user, date) {
  const stmts = [db.prepare("UPDATE sessions SET status = 'ended', ended = ?, result = ? WHERE id = ?").bind(clock.now(), JSON.stringify(result), id)];
  for (const e of errors) {
    stmts.push(db.prepare('INSERT INTO errors (user, session, date, original, corrected, structure, self_corrected) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(user, id, date, e.original || '', e.corrected || '', e.structure || '', e.selfCorrected ? 1 : 0));
  }
  await db.batch(stmts);
}

/** A session whose end failed half way goes back to "started", so it can be ended again. */
export async function releaseSession(db, id) {
  await db.prepare("UPDATE sessions SET status = 'started' WHERE id = ? AND status = 'ending'").bind(id).run();
}
