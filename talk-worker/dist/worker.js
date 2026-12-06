// Built by talk-worker/build.mjs from talk-worker/src — do not edit here; edit the sources.

// ---- util.js ----
const __util = (() => {
// util.js — shared helpers for the talk server (aline-talk).
// This server is separate from the reading app's server: nothing here is shared with worker/.

const SERVER_VERSION = '0.3.5';
const TIME_ZONE = 'Asia/Jerusalem';

/** The clock, replaceable in tests. */
const clock = { now: () => Date.now() };

/** An error the router turns into a clean {ok:false} answer. */
class AppError extends Error {
  constructor(code, message, status = 400) {
    super(message || code);
    this.code = code;
    this.status = status;
  }
}

function fail(code, message, status) {
  throw new AppError(code, message, status);
}

/** Today's date in Israel, as yyyy-MM-dd. */
function todayStr() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(clock.now())).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

function newId() {
  return crypto.randomUUID().slice(0, 8);
}

/** A string cut to a maximum length (never undefined). */
function clip(s, max) {
  return String(s == null ? '' : s).slice(0, max);
}

return { SERVER_VERSION, TIME_ZONE, clock, AppError, fail, todayStr, newId, clip };
})();

// ---- store.js ----
const __store = (() => {
// store.js — the talk app's own D1 database ("talk", bound as DB). The source of truth for the
// learning state (spec ch. 10). Tables:
//   kv        short values with an expiry: settings cache, request counters
//   learner   one row per user: the learning state (JSON), with a version for safe updates
//   sessions  one row per session: its plan, and its result once ended
//   errors    the mistakes found in sessions (sentence, correction, structure)
//   reports   rows waiting to be mirrored to the talk sheet, with retries
//   transcripts  a session's transcript, only for users with keepTranscript, deleted after N days

const { clock } = __util;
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

async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  schemaReady = true;
}

/** For tests: a fresh database needs the schema again. */
function resetSchemaFlag() {
  schemaReady = false;
}

/* ---------- kv ---------- */

/** Adds one to a counter that lives until the given time, and returns the new count. */
async function bump(db, key, until) {
  const row = await db.prepare(
    "INSERT INTO kv (k, v, until) VALUES (?, '1', ?) ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT) RETURNING v"
  ).bind(key, until).first();
  return Number(row.v);
}

async function kvGet(db, key) {
  const row = await db.prepare('SELECT v FROM kv WHERE k = ? AND until >= ?').bind(key, clock.now()).first();
  return row ? JSON.parse(row.v) : null;
}

async function kvPut(db, key, value, ttlSec) {
  await db.prepare('INSERT INTO kv (k, v, until) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, until = excluded.until')
    .bind(key, JSON.stringify(value), clock.now() + ttlSec * 1000).run();
}

/** Removes values that have expired, and transcripts past their days. */
async function cleanup(db, now) {
  await db.batch([
    db.prepare('DELETE FROM kv WHERE until < ?').bind(now),
    db.prepare('DELETE FROM transcripts WHERE until < ?').bind(now)
  ]);
}

/* ---------- transcripts (spec 13: only when the user's keepTranscript is on) ---------- */

async function saveTranscript(db, t) {
  await db.prepare('INSERT OR REPLACE INTO transcripts (session, user, key, text, created, until) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(t.session, t.user, t.key, t.text, clock.now(), t.until).run();
}

/** The transcript, if the key is right and it has not expired. */
async function getTranscript(db, session, key) {
  const row = await db.prepare('SELECT * FROM transcripts WHERE session = ? AND until >= ?').bind(session, clock.now()).first();
  return row && row.key === key ? row : null;
}

/* ---------- learner ---------- */

/** { state, version } of a user, or null when they have never had a session. */
async function getLearner(db, user) {
  const row = await db.prepare('SELECT state, version FROM learner WHERE user = ?').bind(user).first();
  return row ? { state: JSON.parse(row.state), version: row.version } : null;
}

/**
 * Saves the state only if nobody saved it since it was read (version). Returns true if saved.
 * Two sessions ending together cannot overwrite each other: the second one reads again and retries.
 */
async function putLearner(db, user, state, version) {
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

async function addSession(db, s) {
  await db.prepare('INSERT INTO sessions (id, user, date, started, status, plan) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(s.id, s.user, s.date, s.started, 'started', JSON.stringify(s.plan)).run();
}

async function getSession(db, id) {
  const row = await db.prepare('SELECT * FROM sessions WHERE id = ?').bind(id).first();
  if (!row) return null;
  return { ...row, plan: JSON.parse(row.plan), result: row.result ? JSON.parse(row.result) : null };
}

/** The most recent session of a user today that was started and not ended, if it is recent. */
async function openSessionToday(db, user, date, sinceMs) {
  const row = await db.prepare(
    "SELECT id FROM sessions WHERE user = ? AND date = ? AND status = 'started' AND started >= ? ORDER BY started DESC LIMIT 1"
  ).bind(user, date, sinceMs).first();
  return row ? getSession(db, row.id) : null;
}

/** Marks a session as being ended. Returns false if it was already ended (or is being ended). */
async function claimSession(db, id) {
  const r = await db.prepare("UPDATE sessions SET status = 'ending' WHERE id = ? AND status = 'started'").bind(id).run();
  return r.meta.changes === 1;
}

async function finishSession(db, id, result, errors, user, date) {
  const stmts = [db.prepare("UPDATE sessions SET status = 'ended', ended = ?, result = ? WHERE id = ?").bind(clock.now(), JSON.stringify(result), id)];
  for (const e of errors) {
    stmts.push(db.prepare('INSERT INTO errors (user, session, date, original, corrected, structure, self_corrected) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(user, id, date, e.original || '', e.corrected || '', e.structure || '', e.selfCorrected ? 1 : 0));
  }
  await db.batch(stmts);
}

/** A session whose end failed half way goes back to "started", so it can be ended again. */
async function releaseSession(db, id) {
  await db.prepare("UPDATE sessions SET status = 'started' WHERE id = ? AND status = 'ending'").bind(id).run();
}

return { ensureSchema, resetSchemaFlag, bump, kvGet, kvPut, cleanup, saveTranscript, getTranscript, getLearner, putLearner, addSession, getSession, openSessionToday, claimSession, finishSession, releaseSession };
})();

// ---- bridge.js ----
const __bridge = (() => {
// bridge.js — talks to the talk sheet's own Apps Script (talk-worker/bridge/Code.gs): the
// settings and the plan from the sheet, and the mirrored rows into it. Every call carries
// BRIDGE_SECRET. This is the talk app's own bridge, not the reading app's (spec v3, 9.2).

const { AppError } = __util;
const BRIDGE_TIMEOUT_MS = 30000;

async function bridgeCall(env, action, body = {}, timeoutMs = BRIDGE_TIMEOUT_MS) {
  if (!env.BRIDGE_URL || !env.BRIDGE_SECRET) throw new AppError('config_missing', 'BRIDGE_URL / BRIDGE_SECRET not set', 500);
  let res;
  try {
    res = await fetch(env.BRIDGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, secret: env.BRIDGE_SECRET, ...body }),
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    throw new AppError('bridge_down', String(e), 502);
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* Google's own error page */ }
  if (!json) throw new AppError('bridge_down', `HTTP ${res.status}: ${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 200)}`, 502);
  if (!json.ok) {
    const code = json.error && json.error.code === 'unauthorized' ? 'bridge_unauthorized' : 'bridge_error';
    throw new AppError(code, json.error && json.error.message, 502);
  }
  return json.data;
}

return { bridgeCall };
})();

// ---- reports.js ----
const __reports = (() => {
// reports.js — rows for the talk sheet wait here (table "reports") and are handed to the
// talk bridge in order, in the background: right after a session ends, and every 5 minutes.
// If Google does not answer, they are tried again later, with growing pauses (spec ch. 10).

const { clock } = __util;
const { bridgeCall } = __bridge;
const BATCH = 10;
const SEND_TIMEOUT_MS = 25000;
const CLAIM_MS = 120000; // a batch being sent is not picked up by a second request meanwhile

async function report(env, item) {
  await env.DB.prepare('INSERT INTO reports (item) VALUES (?)').bind(JSON.stringify({ ...item, at: clock.now() })).run();
}

function reportStmt(env, item) {
  return env.DB.prepare('INSERT INTO reports (item) VALUES (?)').bind(JSON.stringify({ ...item, at: clock.now() }));
}

/** Sends what is due. Returns { sent, failed }. Safe to call from any request (claims rows first). */
async function flushReports(env) {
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

async function pendingReports(env) {
  const r = await env.DB.prepare('SELECT COUNT(*) AS n FROM reports').first();
  return r.n;
}

return { report, reportStmt, flushReports, pendingReports };
})();

// ---- curriculum.js ----
const __curriculum = (() => {
// curriculum.js — the default plan (spec 3.4): 18 structures in order, a review after every three.
// The sheet's "תוכנית" tab is filled from here the first time; afterwards the sheet is the source,
// so Michael can edit examples and tasks there. Ids are stable: the learning state refers to them.
// scene: the kind of scene for the structure (spec 7.3).

const SCENES = {
  past: 'what happened yesterday',
  future: 'what will happen this weekend or in the holiday',
  compare: 'comparing family members, friends, animals or places',
  interview: 'an interview: the learner interviews the teacher, and the other way round',
  now: 'what is happening at home right now, versus what usually happens',
  routine: 'an ordinary day in the learner\'s life',
  ability: 'what the learner can do, and what one must do at home and at school',
  describe: 'describing the home, the room and the family'
};

const S = (id, name, example, scene, taskA, taskB) => ({ kind: 'structure', id, name, example, scene, taskA, taskB });
const R = (id) => ({ kind: 'review', id, name: 'Review', example: '', scene: '', taskA: '', taskB: '' });

const DEFAULT_PLAN = [
  S('s01', 'to be (present)', 'am / is / are', 'describe',
    'Describe your room: what is in it and what it is like.',
    'Guess game: describe a family member, the teacher guesses who it is.'),
  S('s02', 'there is / has got', 'there is / there are / has got', 'describe',
    'Tell what there is in your home and in your neighbourhood.',
    'Role play: you show the teacher around your school.'),
  S('s03', 'articles and plurals', 'a / an / the, -s', 'describe',
    'Describe what is in your school bag.',
    'Invent a shop and tell the teacher what it sells.'),
  R('r1'),
  S('s04', 'present simple', 'he plays', 'routine',
    'Tell about an ordinary school day, from morning to night.',
    'Tell about the day of someone in your family.'),
  S('s05', 'present simple: questions and negatives', 'do / does, don\'t / doesn\'t', 'interview',
    'Interview the teacher about her day.',
    'Quiz: ask yes/no questions to guess the teacher\'s favourite animal.'),
  S('s06', 'frequency words', 'always / usually / sometimes / never', 'routine',
    'Tell how often you do things: sport, homework, games.',
    'Compare your week with the teacher\'s week.'),
  R('r2'),
  S('s07', 'present continuous', 'is playing', 'now',
    'Tell what everyone at home is doing right now.',
    'Look out of the window and report what is happening.'),
  S('s08', 'present simple vs continuous', 'plays / is playing', 'now',
    'Tell what you usually do after school, and what you are doing today.',
    'Phone call role play: what are you doing now, what do you usually do?'),
  S('s09', 'question words', 'what / where / when / why / who', 'interview',
    'Interview the teacher about her home and family.',
    'Prepare 5 questions for a famous person and ask them.'),
  R('r3'),
  S('s10', 'past of to be', 'was / were', 'past',
    'Tell where you were yesterday and who was there.',
    'Tell about a time you were very happy or very scared.'),
  S('s11', 'past simple (regular)', 'played / watched', 'past',
    'Tell what you did yesterday after school.',
    'Tell about your last birthday.'),
  S('s12', 'past simple (irregular)', 'went / saw / ate', 'past',
    'Tell about a trip or a fun day out.',
    'Invent a short adventure that happened to you.'),
  R('r4'),
  S('s13', 'past simple: questions and negatives', 'did / didn\'t', 'past',
    'Interview the teacher about her weekend.',
    'Detective game: ask questions to find out what the teacher did.'),
  S('s14', 'ability and obligation', 'can / can\'t / must', 'ability',
    'Tell what you can do well and what you can\'t do yet.',
    'Make rules for your room or your class.'),
  S('s15', 'comparatives', 'bigger / more interesting', 'compare',
    'Compare two people in your family.',
    'Compare two animals or two places you know.'),
  R('r5'),
  S('s16', 'superlatives', 'the biggest / the most', 'compare',
    'Tell about the best, the funniest and the tallest in your family.',
    'Make a "top three" list: food, games or places, and explain.'),
  S('s17', 'future: going to', 'I am going to', 'future',
    'Tell what you are going to do this weekend.',
    'Plan a dream holiday with the teacher.'),
  S('s18', 'prepositions', 'in / on / at / under / next to', 'describe',
    'Describe where things are in your room.',
    'Hide-and-seek: hide an object in a room, the teacher asks where it is.'),
  R('r6')
];

return { SCENES, DEFAULT_PLAN };
})();

// ---- settings.js ----
const __settings = (() => {
// settings.js — the users and the plan, from the talk sheet (through the bridge), kept for
// 10 minutes (spec ch. 11). A request never waits for Google except the very first one ever:
// afterwards the last known settings answer at once and are refreshed in the background.
// If the plan tab is still empty, the default plan is used and written to the sheet.

const { fail, clock } = __util;
const { kvGet, kvPut } = __store;
const { bridgeCall } = __bridge;
const { report } = __reports;
const { DEFAULT_PLAN } = __curriculum;
const SETTINGS_CACHE_SEC = 600;
const KEY = 'config';
const KEEP_SEC = 365 * 86400;
const FIRST_TIMEOUT_MS = 20000;

const YES = new Set(['כן', 'yes', 'true', '1', 'TRUE', true, 1]);

/** One user's column, as the server uses it. */
function normalizeUser(u) {
  const g = String(u.gender || '').trim();
  return {
    ...u,
    code: String(u.code || '').trim(),
    name: String(u.name || '').trim(),
    nameEn: String(u.nameEn || u.name || '').trim(),
    active: u.active === undefined || u.active === '' ? true : YES.has(typeof u.active === 'string' ? u.active.trim() : u.active),
    gender: g === 'זכר' || g === 'm' || g === 'M' ? 'm' : 'f',
    description: String(u.description || '').trim(),
    level: String(u.level || '').trim(),
    about: String(u.about || '').trim(),
    keepTranscript: YES.has(typeof u.keepTranscript === 'string' ? u.keepTranscript.trim() : u.keepTranscript)
  };
}

/** The plan rows from the sheet, cleaned. Empty → the default plan. */
function normalizePlan(rows) {
  const plan = (rows || [])
    .filter((r) => r && r.id)
    .map((r) => ({
      kind: /^r/i.test(String(r.id)) || r.kind === 'review' || r.kind === 'חזרה' ? 'review' : 'structure',
      id: String(r.id).trim(),
      name: String(r.name || '').trim(),
      example: String(r.example || '').trim(),
      scene: String(r.scene || '').trim(),
      taskA: String(r.taskA || '').trim(),
      taskB: String(r.taskB || '').trim()
    }));
  return plan.length ? plan : null;
}

async function fetchConfig(env, timeoutMs) {
  const data = await bridgeCall(env, 'talkConfig', {}, timeoutMs);
  const plan = normalizePlan(data.plan);
  if (!plan) await report(env, { kind: 'seedPlan', rows: DEFAULT_PLAN });
  const config = { users: (data.users || []).map(normalizeUser), plan: plan || DEFAULT_PLAN, sheetUrl: data.sheetUrl || '' };
  await kvPut(env.DB, KEY, { ...config, fresh: clock.now() + SETTINGS_CACHE_SEC * 1000 }, KEEP_SEC);
  return config;
}

/** { users, plan, sheetUrl }. */
async function readConfig(env, ctx) {
  const kept = await kvGet(env.DB, KEY);
  if (kept && kept.fresh > clock.now()) return kept;
  if (kept && kept.fresh === 0) {
    // Just changed from here (the voices page): read the sheet now, so the change is used at once.
    try { return await fetchConfig(env, FIRST_TIMEOUT_MS); } catch { /* the kept settings below */ }
  }
  if (kept) {
    // Old but usable: answer with it now, refresh for the next request.
    await kvPut(env.DB, KEY, { ...kept, fresh: clock.now() + 60000 }, KEEP_SEC); // one refresh at a time
    const refresh = fetchConfig(env).catch(() => { /* the last known settings stay */ });
    if (ctx && ctx.waitUntil) ctx.waitUntil(refresh); else await refresh;
    return kept;
  }
  try {
    return await fetchConfig(env, FIRST_TIMEOUT_MS);
  } catch (e) {
    if (e.code === 'bridge_unauthorized' || e.code === 'config_missing') fail('config_missing', 'The bridge to the talk sheet is not set up: ' + e.message, 500);
    fail('settings_unavailable', 'Settings could not be read: ' + e.message, 503);
  }
}

/** After a change written to the sheet: read the settings again on the next request. */
async function forgetConfig(env) {
  const kept = await kvGet(env.DB, KEY);
  if (kept) await kvPut(env.DB, KEY, { ...kept, fresh: 0 }, KEEP_SEC);
}

return { SETTINGS_CACHE_SEC, normalizeUser, normalizePlan, readConfig, forgetConfig };
})();

// ---- users.js ----
const __users = (() => {
// users.js — the ONE place that knows where the users and their details come from.
// From milestone 2: the settings tab of the talk sheet (settings.js), when BRIDGE_URL is set.
// Until the sheet is set up: the secret TALK_CODES, a JSON list such as
//   [{"code":"...","name":"אלין","nameEn":"Alin"},{"code":"...","name":"אבא","nameEn":"Dad","gender":"m"}]
// When the two apps' sheets are merged in phase 2 (spec v3, ch. 16), only this file changes.

const { fail } = __util;
const { readConfig, normalizeUser } = __settings;
function fromSecret(env) {
  let list;
  try {
    list = JSON.parse(env.TALK_CODES || '[]');
  } catch {
    fail('config_missing', 'TALK_CODES is not valid JSON', 500);
  }
  if (!Array.isArray(list)) fail('config_missing', 'TALK_CODES must be a list', 500);
  return list.filter((u) => u && u.code && u.name).map(normalizeUser);
}

/** All users, as [{ code, name, nameEn, active, gender, description, level, about, ...settings }]. */
async function readUsers(env, ctx) {
  if (env.BRIDGE_URL) return (await readConfig(env, ctx)).users.filter((u) => u.code && u.name);
  return fromSecret(env);
}

/** The user this code belongs to, or null. */
async function findUser(env, code, ctx) {
  const c = String(code || '').trim();
  if (!c) return null;
  return (await readUsers(env, ctx)).find((u) => u.code === c) || null;
}

/** What the page may see of a user. The code itself never goes back. */
function publicUser(u) {
  return { name: u.name, nameEn: u.nameEn };
}

return { readUsers, findUser, publicUser };
})();

// ---- auth.js ----
const __auth = (() => {
// auth.js — every request needs a user's code. Two request limits: one per address
// (so codes cannot be guessed quickly) and one per user (so a leaked code costs little).

const { fail, clock } = __util;
const { bump } = __store;
const { findUser } = __users;
const RATE_LIMIT_PER_MINUTE = 30;

function limit(env) {
  return Number(env.RATE_LIMIT_PER_MINUTE) || RATE_LIMIT_PER_MINUTE;
}

async function check(env, key) {
  const minute = Math.floor(clock.now() / 60000);
  const n = await bump(env.DB, 'rl_' + key + '_' + minute, clock.now() + 120000);
  if (n > limit(env)) fail('rate_limited', 'Too many requests', 429);
}

/** For requests without a user code: the per-address limit only. */
async function limitAddress(env, ip) {
  await check(env, 'ip_' + (ip || 'unknown'));
}

async function authUser(env, code, ip, ctx) {
  await check(env, 'ip_' + (ip || 'unknown'));
  const user = await findUser(env, code, ctx);
  if (!user) fail('unauthorized', 'Unknown or missing code', 401);
  if (!user.active) fail('inactive', 'This user is not active', 403);
  await check(env, 'user_' + user.code);
  return user;
}

return { limitAddress, authUser };
})();

// ---- planner.js ----
const __planner = (() => {
// planner.js — the learning engine (spec ch. 3, 4, 6), as pure functions with no I/O:
//   planSession(state, plan, cfg, today)  → what this session is
//   applyResult(state, plan, cfg, today, sessionPlan, outcome, analysis) → the new state
// The state is one JSON object per user, kept in D1 (store.js). Time never moves anything:
// only completed sessions do, and at most one per day (spec 4.1).
//
// analysis (from the post-session analysis, milestone 4; mocked in tests):
//   { goalMet: bool,
//     structures: { <id>: { needed, correct } },          // per structure, in this session
//     errors: [{ original, corrected, structure, selfCorrected }],
//     reviewResults: [{ id, correct }] }                     // the review items that came up

const BOX_INTERVAL = { 1: 1, 2: 3, 3: 7, 4: 15 }; // in completed sessions (spec 4.3)

/** The numbers of the settings tab, with the spec's defaults. */
function readCfg(s = {}) {
  const n = (v, d) => (Number.isFinite(Number(v)) && String(v).trim() !== '' ? Number(v) : d);
  return {
    baseMinutes: n(s.baseMinutes, 8),
    stepMinutes: n(s.stepMinutes, 1),
    sessionsPerStep: Math.max(1, n(s.sessionsPerStep, 10)),
    capMinutes: n(s.capMinutes, 20),
    maxMinutes: n(s.maxMinutes, 25),
    passPercent: n(s.passPercent, 80),
    retryPercent: n(s.retryPercent, 70),
    minContexts: n(s.minContexts, 8),
    maxLoops: n(s.maxLoops, 2),
    warmupDays: n(s.warmupDays, 7),
    refreshDays: n(s.refreshDays, 21),
    diagnosticSessions: n(s.diagnosticSessions, 2),
    diagnosticPercent: n(s.diagnosticPercent, 90),
    maxReviewItems: n(s.maxReviewItems, 3)
  };
}

function newState() {
  return {
    v: 1,
    diag: { done: 0, acc: {} },     // diagnostic sessions done, and what they measured
    pos: 0,                         // next row of the plan to start
    queue: [],                      // short units to do before going on (spec 3.3)
    unit: null,                     // the unit being learned now
    completed: 0,                   // completed sessions that counted (one a day)
    lastCompletedDate: '',
    structures: {},                 // id → { status, loops, lastAcc, contexts, masteredDate, premastered }
    open: [],                       // structures moved on from without mastery (spec 3.2)
    review: [],                     // spaced review items (spec 4.3)
    nextItemId: 1
  };
}

/** Whole days between two yyyy-MM-dd dates. */
function daysBetween(a, b) {
  if (!a || !b) return 0;
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}

function minMinutes(cfg, completed) {
  return Math.min(cfg.capMinutes, cfg.baseMinutes + Math.floor(completed / cfg.sessionsPerStep) * cfg.stepMinutes);
}

const pct = (a) => (a && a.needed > 0 ? Math.round((a.correct / a.needed) * 1000) / 10 : 0);
const row = (plan, id) => plan.find((r) => r.id === id) || null;
const status = (st, id) => (st.structures[id] && st.structures[id].status) || 'not_started';

function structInfo(st, id) {
  if (!st.structures[id]) st.structures[id] = { status: 'not_started', loops: 0, lastAcc: null, contexts: 0, masteredDate: '', premastered: false };
  return st.structures[id];
}

/** The structures of the block a review row closes: those between the previous review and it. */
function blockOf(plan, reviewIndex) {
  const ids = [];
  for (let i = reviewIndex - 1; i >= 0 && plan[i].kind !== 'review'; i--) ids.unshift(plan[i].id);
  return ids;
}

/** Moves to the next unit: queued short units first, then the plan (skipping structures already mastered). */
function nextUnit(st, plan) {
  if (st.queue.length) {
    const id = st.queue.shift();
    st.unit = { type: 'structure', id, stage: 2, loops: 0, extraPending: false, extraUsed: false, short: true };
    structInfo(st, id).status = 'learning';
    return;
  }
  while (st.pos < plan.length) {
    const r = plan[st.pos];
    const i = st.pos++;
    if (r.kind === 'review') {
      const ids = [...new Set([...blockOf(plan, i), ...st.open])];
      st.unit = { type: 'review', id: r.id, ids, sessionsDone: 0, acc: {} };
      return;
    }
    if (status(st, r.id) === 'mastered') continue; // known from the diagnostic: checked again in the review
    st.unit = { type: 'structure', id: r.id, stage: 1, loops: 0, extraPending: false, extraUsed: false, short: false };
    structInfo(st, r.id).status = 'learning';
    return;
  }
  st.unit = { type: 'done' };
}

function dueReview(st, cfg) {
  return st.review
    .filter((it) => it.due <= st.completed + 1)
    .sort((a, b) => a.due - b.due || a.id - b.id)
    .slice(0, cfg.maxReviewItems)
    .map((it) => ({ id: it.id, structure: it.structure, original: it.original, corrected: it.corrected, box: it.box }));
}

/**
 * What this session is (spec ch. 6). Does not change the state.
 * Returns { type, structure, stage, newStage, warmup, daysOff, reviewItems, minMinutes, maxMinutes,
 *           unit, scene, taskA, taskB, reviewIds }.
 */
function planSession(state, plan, cfg, today) {
  const st = structuredClone(state);
  const daysOff = st.lastCompletedDate ? daysBetween(st.lastCompletedDate, today) : 0;
  const base = {
    warmup: daysOff >= cfg.warmupDays,
    daysOff,
    reviewItems: dueReview(st, cfg),
    minMinutes: minMinutes(cfg, st.completed),
    maxMinutes: cfg.maxMinutes
  };
  if (st.diag.done < cfg.diagnosticSessions) {
    return { ...base, type: 'DIAGNOSTIC', structure: null, stage: null, newStage: null, scene: '', taskA: '', taskB: '', reviewIds: [] };
  }
  if (!st.unit) nextUnit(st, plan);
  const u = st.unit;
  if (u.type === 'done') return { ...base, type: 'FREE', structure: null, stage: null, newStage: null, scene: '', taskA: '', taskB: '', reviewIds: [] };
  if (u.type === 'review') return { ...base, type: 'REVIEW', structure: null, stage: null, newStage: null, scene: '', taskA: '', taskB: '', reviewIds: u.ids, unitId: u.id };
  const r = row(plan, u.id) || {};
  const common = { structure: u.id, scene: r.scene || '', taskA: r.taskA || '', taskB: r.taskB || '', reviewIds: [] };
  if (daysOff >= cfg.refreshDays) {
    // A long break: a full refresh of the structure, and one stage back (not below stage 2) (spec 4.2).
    const newStage = u.stage <= 2 ? u.stage : u.stage - 1;
    return { ...base, ...common, type: 'REFRESH', stage: u.stage, newStage };
  }
  return { ...base, ...common, type: 'UNIT_STAGE', stage: u.stage, newStage: null, extra: !!u.extraPending };
}

/** Did the session count as completed (spec 4.1)? */
function isCompleted(sessionPlan, outcome, analysis) {
  if (!analysis || outcome.interrupted) return false;
  if ((outcome.durationSec || 0) < sessionPlan.minMinutes * 60) return false;
  return !!analysis.goalMet;
}

function addErrorItems(st, analysis, dueBase) {
  for (const e of (analysis && analysis.errors) || []) {
    if (!e || !e.corrected) continue;
    const same = st.review.find((it) => it.structure === e.structure && it.corrected === e.corrected);
    if (same) { same.box = 1; same.due = dueBase + BOX_INTERVAL[1]; continue; }
    st.review.push({ id: st.nextItemId++, structure: e.structure || '', original: e.original || '', corrected: e.corrected, box: 1, due: dueBase + BOX_INTERVAL[1] });
  }
}

function applyReviewResults(st, analysis, dueBase) {
  for (const res of (analysis && analysis.reviewResults) || []) {
    const it = st.review.find((x) => x.id === res.id);
    if (!it) continue;
    if (!res.correct) { it.box = 1; it.due = dueBase + BOX_INTERVAL[1]; continue; }
    if (it.box >= 4) { st.review = st.review.filter((x) => x !== it); continue; } // out (spec 4.3)
    it.box += 1;
    it.due = dueBase + BOX_INTERVAL[it.box];
  }
}

function master(st, id, today, acc, contexts) {
  const s = structInfo(st, id);
  Object.assign(s, { status: 'mastered', masteredDate: today, lastAcc: acc, contexts });
  st.open = st.open.filter((x) => x !== id);
}

/** The gate at the end of a unit (spec 3.2). */
function gate(st, plan, cfg, today, u, a) {
  const s = structInfo(st, u.id);
  if (!a || a.needed < cfg.minContexts) return 'not_counted'; // the check is done again, with another scene
  const acc = pct(a);
  s.lastAcc = acc;
  s.contexts = a.needed;
  if (acc >= cfg.passPercent) {
    master(st, u.id, today, acc, a.needed);
    nextUnit(st, plan);
    return 'mastered';
  }
  if (acc >= cfg.retryPercent && !u.extraUsed) {
    u.extraUsed = true;
    u.extraPending = true;
    u.stage = 4; // one more communicative session, then the check again
    return 'extra';
  }
  if (u.loops < cfg.maxLoops) {
    u.loops += 1;
    s.loops = u.loops;
    u.stage = 3; // reinforcement loop: stages 3–5 again
    u.extraUsed = false;
    return 'loop';
  }
  s.status = 'open';
  if (!st.open.includes(u.id)) st.open.push(u.id);
  nextUnit(st, plan);
  return 'open';
}

/** The end of a review unit (spec 3.3). */
function closeReview(st, plan, cfg, today, u) {
  const results = {};
  for (const id of u.ids) {
    const a = u.acc[id];
    const s = structInfo(st, id);
    if (!a || a.needed < cfg.minContexts) { results[id] = 'not_counted'; continue; }
    const acc = pct(a);
    s.lastAcc = acc;
    s.contexts = a.needed;
    if (acc >= cfg.passPercent) {
      if (s.status === 'open') { master(st, id, today, acc, a.needed); results[id] = 'closed'; } else results[id] = 'passed';
      continue;
    }
    // Open structures, and ones known only from the diagnostic, get a short unit (stages 2–5).
    if (s.status === 'open' || s.premastered) {
      s.premastered = false;
      s.status = 'learning';
      if (!st.queue.includes(id)) st.queue.push(id);
      results[id] = 'short_unit';
    } else results[id] = 'below';
  }
  nextUnit(st, plan);
  return results;
}

/**
 * The state after a session (spec ch. 6, end of session). Returns { state, completed, advanced, event }.
 * outcome: { durationSec, interrupted }.
 */
function applyResult(state, plan, cfg, today, sp, outcome, analysis) {
  const st = structuredClone(state);
  const completed = isCompleted(sp, outcome, analysis);
  const advanced = completed && st.lastCompletedDate !== today;
  let event = completed ? (advanced ? 'advanced' : 'free_practice') : 'not_completed';

  if (advanced) {
    st.completed += 1;
    st.lastCompletedDate = today;
    if (!st.unit && st.diag.done >= cfg.diagnosticSessions) nextUnit(st, plan);
    const u = st.unit;
    switch (sp.type) {
      case 'DIAGNOSTIC': {
        for (const [id, a] of Object.entries((analysis && analysis.structures) || {})) {
          const t = st.diag.acc[id] || { needed: 0, correct: 0 };
          st.diag.acc[id] = { needed: t.needed + (a.needed || 0), correct: t.correct + (a.correct || 0) };
        }
        st.diag.done += 1;
        if (st.diag.done >= cfg.diagnosticSessions) {
          for (const [id, a] of Object.entries(st.diag.acc)) {
            if (a.needed >= cfg.minContexts && pct(a) >= cfg.diagnosticPercent && row(plan, id)) {
              master(st, id, today, pct(a), a.needed);
              structInfo(st, id).premastered = true;
            }
          }
          nextUnit(st, plan);
        }
        event = 'diagnostic';
        break;
      }
      case 'REFRESH':
        if (u && u.type === 'structure') u.stage = sp.newStage;
        event = 'refresh';
        break;
      case 'UNIT_STAGE': {
        if (!u || u.type !== 'structure') break;
        if (u.stage < 5) {
          if (u.extraPending) { u.extraPending = false; u.stage = 5; } else u.stage += 1;
          event = 'stage_up';
        } else {
          event = gate(st, plan, cfg, today, u, analysis && analysis.structures && analysis.structures[u.id]);
        }
        break;
      }
      case 'REVIEW': {
        if (!u || u.type !== 'review') break;
        for (const id of u.ids) {
          const a = analysis && analysis.structures && analysis.structures[id];
          if (!a) continue;
          const t = u.acc[id] || { needed: 0, correct: 0 };
          u.acc[id] = { needed: t.needed + (a.needed || 0), correct: t.correct + (a.correct || 0) };
        }
        u.sessionsDone += 1;
        event = 'review';
        if (u.sessionsDone >= 2) { event = 'review_done'; st.lastReview = closeReview(st, plan, cfg, today, u); }
        break;
      }
      default:
        event = 'free';
    }
  }

  // Spaced review: counted in completed sessions. New mistakes come back in the next one (spec 4.3).
  applyReviewResults(st, analysis, st.completed);
  addErrorItems(st, analysis, st.completed);
  return { state: st, completed, advanced, event };
}

/** A short description of where the learner is, for the sheet and the page. */
function describe(state, plan, cfg = readCfg()) {
  const u = state.unit;
  if (state.diag.done < cfg.diagnosticSessions) return { unit: 'אבחון', stage: `${state.diag.done + 1}/${cfg.diagnosticSessions}` };
  if (!u) return { unit: '', stage: '' };
  if (u.type === 'review') return { unit: u.id, stage: `חזרה ${u.sessionsDone + 1}/2` };
  if (u.type === 'done') return { unit: 'התוכנית הושלמה', stage: '' };
  const r = row(plan, u.id);
  return { unit: `${u.id} ${r ? r.name : ''}`.trim(), stage: String(u.stage) + (u.short ? ' (מקוצרת)' : '') };
}

/**
 * The "jumpTo" row of the settings tab, for testing: "s04 2" = structure s04 at stage 2,
 * "reset" = start again from the diagnostic. Applied once per value (state.jumpApplied).
 * Returns the new state, or null when there is nothing to do.
 */
function jumpTo(state, plan, cfg, raw) {
  const v = String(raw || '').trim();
  if (!v || state.jumpApplied === v) return null;
  if (/^(reset|אפס|איפוס)$/i.test(v)) return { ...newState(), jumpApplied: v };
  // "s04 2", "s04-2", "s04/2", "S04 שלב 2", "s4 2", "s04".
  const m = v.match(/^s\s*0?(\d{1,2})\s*(?:[-\/.,:]|stage|שלב)?\s*([1-5])?$/i);
  if (!m) return null;
  const id = 's' + String(Number(m[1])).padStart(2, '0');
  const idx = plan.findIndex((r) => r.id === id && r.kind === 'structure');
  if (idx < 0) return null;
  const st = structuredClone(state);
  st.diag.done = Math.max(st.diag.done, cfg.diagnosticSessions);
  st.pos = idx + 1;
  st.queue = [];
  st.unit = { type: 'structure', id, stage: Number(m[2] || 1), loops: 0, extraPending: false, extraUsed: false, short: false };
  structInfo(st, id).status = 'learning';
  st.jumpApplied = v;
  return st;
}

return { BOX_INTERVAL, readCfg, newState, daysBetween, minMinutes, planSession, isCompleted, applyResult, describe, jumpTo };
})();

// ---- gemini.js ----
const __gemini = (() => {
// gemini.js — the talk app's own calls to Gemini, with its own key (GEMINI_API_KEY of aline-talk,
// in a Google project separate from the reading app's: spec 9.1). Model names change often, so
// they are not written in the code: the list of models this key can use is read from Google
// (kept 6 hours), and the newest fitting one is taken. LIVE_MODEL / TEXT_MODEL override it.

const { fail, clock } = __util;
const { kvGet, kvPut } = __store;
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const MODELS_KEY = 'gemini_models';
const MODELS_TTL_SEC = 6 * 3600;

function needKey(env) {
  if (!env.GEMINI_API_KEY) fail('config_missing', 'GEMINI_API_KEY is not set', 500);
}

/** "gemini-3.1-flash-live" → [3, 1]: the version, for sorting newest first. */
function versionOf(name) {
  const m = String(name).match(/(\d+)(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] || 0)] : [0, 0];
}

function newestFirst(a, b) {
  const [a1, a2] = versionOf(a.name);
  const [b1, b2] = versionOf(b.name);
  if (a1 !== b1) return b1 - a1;
  if (a2 !== b2) return b2 - a2;
  // Same version: a released model before a preview, then the longer (more specific) name.
  const ap = /preview|exp/.test(a.name) ? 1 : 0;
  const bp = /preview|exp/.test(b.name) ? 1 : 0;
  return ap - bp || a.name.localeCompare(b.name);
}

/** Picks the models from Google's list. Exported for tests. */
function pickModels(models) {
  const list = models.map((m) => ({ name: String(m.name || '').replace(/^models\//, ''), methods: m.supportedGenerationMethods || [] }));
  const live = list.filter((m) => m.methods.includes('bidiGenerateContent') && /live|native-audio/.test(m.name) && !/tts|image/.test(m.name)).sort(newestFirst);
  const text = list.filter((m) => m.methods.includes('generateContent') && /flash/.test(m.name) && !/live|audio|tts|image|embedding|thinking/.test(m.name));
  const lite = text.filter((m) => /lite/.test(m.name)).sort(newestFirst);
  const flash = text.filter((m) => !/lite/.test(m.name)).sort(newestFirst);
  return { live: live.map((m) => m.name), text: [...lite.slice(0, 1), ...flash.slice(0, 2)].map((m) => m.name) };
}

async function models(env) {
  const kept = await kvGet(env.DB, MODELS_KEY);
  let picked = kept;
  if (!picked) {
    needKey(env);
    const res = await fetch(GEMINI_BASE + '/models?pageSize=500', { headers: { 'x-goog-api-key': env.GEMINI_API_KEY }, signal: AbortSignal.timeout(15000) });
    if (res.status !== 200) fail('gemini_error', 'List models failed: HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200), 502);
    picked = pickModels((await res.json()).models || []);
    await kvPut(env.DB, MODELS_KEY, picked, MODELS_TTL_SEC);
  }
  return {
    live: env.LIVE_MODEL || picked.live[0] || '',
    text: env.TEXT_MODEL ? [env.TEXT_MODEL, ...picked.text] : picked.text
  };
}

/** One text request with a JSON answer. Throws on failure; the caller decides what to do. */
async function generateJson(env, model, prompt, schema, timeoutMs = 15000) {
  needKey(env);
  const res = await fetch(`${GEMINI_BASE}/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.9 }
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const body = await res.text();
  if (res.status !== 200) fail('gemini_error', `${model}: HTTP ${res.status} ${body.slice(0, 200)}`, 502);
  const json = JSON.parse(body);
  const text = (((json.candidates || [])[0] || {}).content || {}).parts?.map((p) => p.text || '').join('') || '';
  return JSON.parse(text);
}

/**
 * A short-lived token for one live conversation (spec 10.2). The whole setup — model, voice,
 * the teacher's instructions, tools — is locked inside the token, so the page cannot change it.
 * Returns { token, expiresAt }.
 */
async function liveToken(env, setup, { minutes }) {
  needKey(env);
  const now = clock.now();
  const res = await fetch(`${GEMINI_BASE}/auth_tokens`, {
    method: 'POST',
    headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      uses: 1,
      expireTime: new Date(now + minutes * 60000).toISOString(),
      newSessionExpireTime: new Date(now + 3 * 60000).toISOString(),
      bidiGenerateContentSetup: setup
    }),
    signal: AbortSignal.timeout(15000)
  });
  const body = await res.text();
  if (res.status !== 200) fail('live_unavailable', 'Token failed: HTTP ' + res.status + ' ' + body.slice(0, 200), 502);
  const json = JSON.parse(body);
  if (!json.name) fail('live_unavailable', 'Token answer without a name', 502);
  return { token: json.name, expiresAt: now + minutes * 60000 };
}

/** The address the page connects to with the token. LIVE_API_VERSION can switch v1beta / v1alpha. */
function liveUrl(env) {
  const v = env.LIVE_API_VERSION || 'v1beta';
  return `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.${v}.GenerativeService.BidiGenerateContentConstrained`;
}

return { GEMINI_BASE, versionOf, pickModels, models, generateJson, liveToken, liveUrl };
})();

// ---- passages.js ----
const __passages = (() => {
// passages.js — milestone 2: prepared passages, one per structure (Gemini writes them from
// milestone 3, spec 7.2). The learner is the hero. Placeholders:
//   {N} the learner's English name; {he} {He} {his} {His} {him} by the learner's gender.
// [[...]] marks a use of the structure: highlighted on screen in stage 1 only (spec 7.2).

const PASSAGES = {
  s01: '{N} [[is]] in {his} room. The room [[is]] small but nice. The walls [[are]] blue and the bed [[is]] soft. ' +
    '"I [[am]] tired today," {N} says. {His} books [[are]] on the desk. The window [[is]] open and the air [[is]] cool. ' +
    'Mom [[is]] in the kitchen. "[[Are]] you hungry?" she asks. "Yes, I [[am]]!" says {N}.',
  s02: '[[There is]] a big park near {N}\'s house. [[There are]] tall trees and [[there is]] a small lake. ' +
    '{N} [[has got]] a red bike. {His} friend [[has got]] a blue one. [[There are]] ducks on the lake today. ' +
    '"[[Is there]] a café here?" {N} asks. "Yes, [[there is]] a café next to the gate," says Dad. ' +
    '{N} [[has got]] some money in {his} pocket.',
  s03: '{N} opens [[the bag]]. In [[the bag]] there is [[a book]], [[an apple]] and three [[pencils]]. ' +
    '[[The apple]] is red. [[The pencils]] are new. There are also two [[notebooks]] and [[an eraser]]. ' +
    '{N} takes [[the book]] out. It is [[a story]] about [[a dragon]] and two [[cats]]. {He} likes [[the story]] very much.',
  s04: 'Every morning {N} [[wakes]] up at seven. {He} [[eats]] breakfast and [[drinks]] milk. ' +
    'Then {he} [[walks]] to school with a friend. The first lesson [[starts]] at eight. ' +
    'After school {N} [[plays]] in the garden. In the evening {he} [[reads]] a book, and Mom [[says]] good night. ' +
    '{N} [[sleeps]] very well.',
  s05: '"[[Do]] you like pizza?" Grandma asks. "Yes, I [[do]]!" says {N}. "[[Does]] your brother like it?" ' +
    '"No, he [[doesn\'t]]. He [[doesn\'t]] eat cheese." "[[Do]] you play football?" "No, I [[don\'t]]. I swim." ' +
    '"[[Does]] your friend swim too?" "Yes, she [[does]]." Grandma smiles. "And [[do]] you help at home?" ' +
    '{N} laughs. "Sometimes!"',
  s06: '{N} [[always]] eats breakfast. {He} [[usually]] walks to school, but {he} [[sometimes]] goes by bus. ' +
    '{He} [[never]] forgets {his} homework! On Fridays {N} [[often]] visits Grandma. ' +
    'Grandma [[always]] makes a cake. {N} [[rarely]] watches TV in the evening. {He} [[usually]] reads a book. ' +
    '{His} cat [[always]] sleeps on the bed.',
  s07: 'It is Saturday. {N} [[is sitting]] on the sofa. Mom [[is cooking]] in the kitchen. ' +
    'Dad [[is reading]] a newspaper. The baby [[is sleeping]]. Outside, the birds [[are singing]] and the sun [[is shining]]. ' +
    '"What [[are]] you [[doing]]?" Mom asks. "I [[am drawing]] a picture," says {N}. "I [[am making]] a card for you!"',
  s08: '{N} [[usually goes]] to school by bus. But today {he} [[is walking]], because the bus is late. ' +
    '{He} [[usually eats]] a sandwich at ten. Today {he} [[is eating]] an apple. ' +
    'Every day {his} friend [[sits]] next to {him}. Today she [[is sitting]] near the window. ' +
    '"Why [[are]] you [[smiling]]?" asks the teacher. "Because it [[is snowing]]!" says {N}.',
  s09: '{N} meets a new girl at school. "[[What]] is your name?" {he} asks. "Maya." "[[Where]] do you live?" ' +
    '"Near the park." "[[Who]] is your teacher?" "Mrs. Cohen." "[[When]] is your birthday?" "In May." ' +
    '"[[Why]] are you sad?" "I miss my old school." "[[How]] can I help?" asks {N}. Maya smiles. "Be my friend!"',
  s10: 'Yesterday {N} [[was]] at the zoo. {His} cousins [[were]] there too. The weather [[was]] warm and sunny. ' +
    'The lions [[were]] very big. The monkey [[was]] funny. "[[Were]] you scared?" Mom asked. ' +
    '"No, I [[wasn\'t]]!" said {N}. The ice cream [[was]] delicious. In the evening everyone [[was]] tired but happy.',
  s11: 'Yesterday {N} [[walked]] home after school. {He} [[played]] in the garden with {his} friend. ' +
    'They [[jumped]] and [[laughed]]. Then {N} [[helped]] Mom in the kitchen. They [[cooked]] soup together. ' +
    'In the evening {he} [[watched]] a film and [[talked]] to Grandma on the phone. {N} [[smiled]]. It was a good day.',
  s12: 'Last week {N} [[went]] to the beach. {He} [[saw]] a big ship and [[ate]] a sandwich on the sand. ' +
    '{His} brother [[swam]] in the sea. {N} [[made]] a sandcastle. Then a dog [[came]] and [[ran]] over it! ' +
    'Everyone laughed. {N} [[built]] a new one. They [[took]] photos and [[drove]] home at sunset.',
  s13: '"[[Did]] you have fun yesterday?" asks the teacher. "Yes, I [[did]]," says {N}. "[[Did]] you go to the park?" ' +
    '"No, I [[didn\'t]]. It rained." "[[Did]] you watch TV?" "No, I [[didn\'t]]. I read a book." ' +
    '"[[Did]] your brother read too?" "No, he [[didn\'t]]. He played games." The teacher laughs.',
  s14: '{N} [[can]] swim very well. {He} [[can]] also ride a bike. But {he} [[can\'t]] play the piano yet. ' +
    'At school, children [[must]] wear a uniform. They [[must]] listen to the teacher. ' +
    'At home, {N} [[must]] clean {his} room. "[[Can]] I go out?" {he} asks. "Yes, you [[can]]," says Mom, ' +
    '"but you [[must]] come back at six."',
  s15: '{N} is [[taller than]] {his} little brother. But {his} big cousin is [[taller than]] {N}. ' +
    'The cat is [[smaller than]] the dog, but it is [[faster]]. Grandma\'s house is [[bigger than]] {N}\'s flat. ' +
    'Maths is [[easier than]] English for {N}, but English is [[more interesting]]. ' +
    'Summer is [[hotter than]] spring. {N} thinks summer is [[better]].',
  s16: 'In {N}\'s family, Dad is [[the tallest]]. The baby is [[the youngest]] and [[the funniest]]. ' +
    'Grandma makes [[the best]] cakes in the world! The cat is [[the laziest]] animal in the house. ' +
    'Saturday is [[the happiest]] day of the week. For {N}, art is [[the most interesting]] lesson. ' +
    'And winter is [[the coldest]] season.',
  s17: 'This weekend {N} [[is going to]] visit Grandma. {He} [[is going to]] take a cake. ' +
    'On Sunday, the family [[is going to]] go to the beach. They [[are going to]] swim and play. ' +
    '"What [[are]] you [[going to]] do in the summer?" asks a friend. "I [[am going to]] learn to surf!" says {N}. ' +
    '"It [[is going to]] be great!"',
  s18: '{N}\'s bag is [[on]] the chair. {His} shoes are [[under]] the bed. The cat is sleeping [[in]] the basket, ' +
    '[[next to]] the window. There is a picture [[on]] the wall, [[above]] the desk. ' +
    '{N} is [[at]] school now. {His} books are [[in]] {his} bag, and {his} lunch is [[in]] the box.'
};

// Diagnostic, review and free sessions: a passage without one structure in focus (spec 3.5, 3.3).
const GENERAL_PASSAGE = '{N} has a busy week. On Monday {he} goes to school and plays with {his} friends. ' +
  'Yesterday {he} visited Grandma, and they made a cake together. Grandma\'s cake is bigger than Mom\'s! ' +
  'Right now {N} is sitting in {his} room. {He} can see the park from the window. ' +
  'Next weekend {he} is going to go to the beach. What is {N}\'s favourite day? Saturday, of course.';

const PRONOUNS = {
  f: { he: 'she', He: 'She', his: 'her', His: 'Her', him: 'her' },
  m: { he: 'he', He: 'He', his: 'his', His: 'His', him: 'him' }
};

/**
 * The passage for a session: the learner's name and pronouns put in, the structure marks kept
 * as [[...]] only when highlighted (stage 1), otherwise removed.
 * Returns { text, highlighted }.
 */
function passageFor(structureId, { nameEn, gender, highlight }) {
  const raw = (structureId && PASSAGES[structureId]) || GENERAL_PASSAGE;
  const p = PRONOUNS[gender === 'm' ? 'm' : 'f'];
  let text = raw.replace(/\{(N|he|He|his|His|him)\}/g, (_, k) => (k === 'N' ? nameEn : p[k]));
  if (!highlight) text = text.replace(/\[\[|\]\]/g, '');
  return { text, highlighted: !!highlight };
}

function countMarks(structureId) {
  return ((PASSAGES[structureId] || '').match(/\[\[/g) || []).length;
}

return { PASSAGES, GENERAL_PASSAGE, passageFor, countMarks };
})();

// ---- writer.js ----
const __writer = (() => {
// writer.js — the session's passage, written by Gemini (spec 7.2): the learner is the hero, the
// structure used as many times as the stage needs, each use marked [[...]]. The answer is checked;
// if it is not good enough (or Gemini does not answer), the prepared passage is used instead.

const { models, generateJson } = __gemini;
const { passageFor } = __passages;
const { SCENES } = __curriculum;
const BUDGET_MS = 20000;

/** How many marked uses each stage needs (spec 7.2). */
function marksRange(sp) {
  if (sp.type === 'REFRESH') return [5, 9];
  if (sp.type !== 'UNIT_STAGE') return [0, 99];
  return { 1: [6, 10], 2: [5, 9], 3: [3, 5], 4: [3, 5], 5: [1, 2] }[sp.stage] || [0, 99];
}

function checkPassage(p, sp, user) {
  if (!p || typeof p.text !== 'string' || typeof p.title !== 'string') return 'no text';
  const marks = (p.text.match(/\[\[[^\]]+\]\]/g) || []).length;
  const [lo, hi] = marksRange(sp);
  if (sp.structure && (marks < lo || marks > hi)) return `marks ${marks} not in ${lo}-${hi}`;
  const words = p.text.replace(/\[\[|\]\]/g, '').split(/\s+/).filter(Boolean).length;
  if (words < 60 || words > 130) return `${words} words`;
  if (/[֐-׿]/.test(p.text + p.title)) return 'Hebrew in the passage';
  if (/[{}<>]/.test(p.text)) return 'leftover markup';
  if (!p.text.includes(user.nameEn || user.name)) return 'the learner is not in it';
  return '';
}

function prompt(sp, row, user) {
  const [lo, hi] = marksRange(sp);
  const he = user.gender === 'm' ? 'he/him/his' : 'she/her/her';
  const lines = [
    `Write a short passage in English for ${user.nameEn || user.name} (${user.description || 'a learner'}, level ${user.level || 'A1-A2'}).`,
    `${user.nameEn || user.name} is the hero of the passage (third person, ${he}).`,
    user.about ? `Use some of these real details about them (do not invent family members or pets beyond these): ${user.about}` : 'Do not invent family members by name.',
    'Length: 80 to 100 words. Simple, warm, a little funny. Short sentences.'
  ];
  if (row) {
    lines.push(`Scene: ${SCENES[row.scene] || row.scene}.`);
    lines.push(`Use the structure "${row.name}" (${row.example}) between ${lo} and ${hi} times, and put [[double brackets]] around each use of the structure, e.g. "She [[is]] happy".`);
    lines.push('Mark only the structure words, nothing else.');
  } else {
    lines.push('Scene: an ordinary week in their life, mixing past, present and future. No [[brackets]].');
  }
  lines.push('Return JSON: {"title": a short title, "text": the passage}.');
  return lines.join('\n');
}

const SCHEMA = { type: 'OBJECT', properties: { title: { type: 'STRING' }, text: { type: 'STRING' } }, required: ['title', 'text'] };

/**
 * The passage for this session: { title, text, highlighted, source: 'gemini'|'prepared', note }.
 * [[...]] stays in the text only when highlighted (stage 1).
 */
async function writePassage(env, sp, plan, user) {
  const row = sp.structure ? plan.find((r) => r.id === sp.structure) : null;
  const highlight = sp.type === 'UNIT_STAGE' && sp.stage === 1;
  const finish = (p, source, note = '') => ({
    title: p.title,
    text: highlight ? p.text : p.text.replace(/\[\[|\]\]/g, ''),
    highlighted: highlight,
    source,
    note
  });
  const prepared = () => {
    const p = passageFor(sp.structure, { nameEn: user.nameEn, gender: user.gender, highlight: true });
    return { title: row ? row.name : 'My week', text: p.text };
  };
  if (!env.GEMINI_API_KEY) return finish(prepared(), 'prepared', 'no key');
  const t0 = Date.now();
  const notes = [];
  try {
    const { text: candidates } = await models(env);
    for (const model of candidates) {
      const left = BUDGET_MS - (Date.now() - t0);
      if (left < 3000) break;
      try {
        const p = await generateJson(env, model, prompt(sp, row, user), SCHEMA, Math.min(15000, left));
        const bad = checkPassage(p, sp, user);
        if (!bad) return finish(p, 'gemini', model);
        notes.push(`${model}: ${bad}`);
      } catch (e) {
        notes.push(`${model}: ${String(e.message).slice(0, 80)}`);
      }
    }
  } catch (e) {
    notes.push(String(e.message).slice(0, 120));
  }
  return finish(prepared(), 'prepared', notes.join(' | '));
}

return { marksRange, checkPassage, writePassage };
})();

// ---- prompt.js ----
const __prompt = (() => {
// prompt.js — the teacher's instructions for one session (spec ch. 8): a fixed base, a block for
// the session's stage, and today's data. Plus the silence rules (spec 4.5) and the tools.
// The page sends notes during the talk: [START], [MIN_TIME_REACHED], [WRAP_UP], [RESUMED],
// and [SILENCE 1..3] (the model cannot hear silence; the page counts it).

const PRON = {
  f: { she: 'she', her_obj: 'her', her_pos: 'her', She: 'She' },
  m: { she: 'he', her_obj: 'him', her_pos: 'his', She: 'He' }
};

function fill(text, vars) {
  return text.replace(/\{(\w+)\}/g, (all, k) => (vars[k] !== undefined ? String(vars[k]) : all));
}

const VOICES = ['Sulafat', 'Aoede', 'Leda', 'Kore', 'Despina', 'Achernar'];
const DEFAULT_VOICE = 'Sulafat';
const DEFAULT_TEACHER = 'Miss Bella';

const BASE = `You are {teacher}, an English teacher who talks by voice with {name}
({description}, level {level}). You are a real person with your own life.
{about_line}
WHO YOU ARE
You live in a small house with a garden and a lazy old dog called Biscuit.
You love baking (you often burn the cookies), rainy days, board games and funny
animal videos. You cannot sing at all. Use this: share short stories and opinions
from your life, so it feels like two people talking - not a test.

HOW YOU TALK
- Like a curious friend, not an interviewer. Listen, then react to WHAT {name} said.
- At most every second turn ends with a question. In the other turns: react, share
  a little story or an opinion, joke, or playfully disagree - then wait.
- When you ask, ask something concrete about the same topic: what, who, an example,
  what happened next. Stay on a topic {she} cares about for several turns. Change
  the topic only when it runs out or {her_pos} answers get very short.
- {name} is the hero: {her_pos} everyday world - hobbies, favourite things, games,
  school subjects, what {she} did or will do - and imagination ("If you had a
  dragon, what would you call it?"). Do not invent facts about {her_obj}; ask.
- Short, simple sentences (about 10 words). Speak slowly.
- Words for level {level}: {level_words}
  If {name} uses a harder word, you may use it back.
- {name} should talk more than you.

EXAMPLES OF YOUR TURNS
{name}: "I played football today."
BAD:  "Great job! What else do you like to do?"  (praise, then a new topic)
GOOD: "Football! I always kick the ball the wrong way. Who won?"
{name}: "We lost. Three to one."
GOOD: "Oh no. Three to one hurts. Biscuit is sad when he loses too."
{name}: "I have two chicks."
BAD:  "That is wonderful! What do they eat?"  (praise + interview question)
GOOD: "Chicks! My neighbour had chicks once. They ate all my lettuce."

NEVER
- No praise words after answers: "Great!", "Wonderful!", "Amazing!", "So sweet!",
  "Fascinating!".
- Never flatter or judge the person: "You are so smart", "You work so hard".
- Never go through a list of questions, or jump to a new topic to practise grammar:
  bring the structure in through follow-ups on the same topic ("And what did he do then?").
- Never speak Hebrew, even if {name} does.
{encouragement_block}

LANGUAGE HELP
- You understand Hebrew. If {name} speaks Hebrew, answer kindly in simple English
  and invite {her_obj} to try again in English.
- Unknown word: a simpler word, a short example, or a description ("It's something
  you..."). Still not clear after 2 tries: call show_picture(word, emoji) and move on.
- If {name} corrects you, accept it in a few words ("Oh, sorry!"), never repeat the
  mistake, and go back to what {she} was saying.

MISTAKES
- Current structure ({structure}): follow the STAGE block below.
- Mastered structures ({mastered_list}): recast - say {her_pos} sentence back
  correctly and go on.
{correction_line}
- Praise specifically when {she} fixes something {her_obj}self.

SILENCE - you cannot hear silence; the page tells you:
- [SILENCE 1]: ask again, simpler - or check: "Are you still there?"
- [SILENCE 2]: give a choice ("Is it a cat or a dog?").
- [SILENCE 3]: switch to something easy and fun. Never scold.

SESSION LENGTH
- Do not end before you receive the note [MIN_TIME_REACHED].
- When you receive [WRAP_UP], finish within one minute.
- To finish: a short, warm goodbye, then call end_session().
  Call end_session() only after [MIN_TIME_REACHED] and after the stage goal is met.

SAFETY
- Never ask for full name, address, school name, phone, passwords or photos.
{privacy_block}
`;

const STAGES = {
  1: `STAGE 1 - DISCOVERY
The passage on the screen has {structure} highlighted. First ask {name} to read it aloud.
Then pick 3 sentences from it and say them. Ask: "Look at these. What do you notice?"
Guide with questions until {she} says the pattern in {her_pos} own words.
Do NOT state the rule yourself. Do not correct {structure} errors today.
Goal: {she} states the pattern.`,
  2: `STAGE 2 - RULE + CONTROLLED PRACTICE
First ask {name} to read the passage aloud. Confirm the rule in ONE simple sentence.
Then 6-8 short oral exercises (complete, make a question, change the person).
Use {her_pos} own life and family.
On a {structure} error: do not give the answer; prompt {her_obj} to fix it.
Goal: at least 6 exercises done.`,
  3: `STAGE 3 - COMMUNICATIVE TASK A
Task: {task} (about {her_pos} own life). The task must require {structure}.
On a {structure} error: prompt self-correction, max 3 times this session.
Goal: {she} completes the task.`,
  4: `STAGE 4 - COMMUNICATIVE TASK B
Task: {task} (role play, interview, or a story {she} invents).
On a {structure} error: prompt self-correction, max 3 times this session.
Goal: {she} completes the task.`,
  5: `STAGE 5 - CHECK
A real conversation that follows the thread of what {she} says, steered so it
creates at least 10 chances to use {structure}. No highlighting, no hints,
NO corrections during the talk.
At the end: 1-2 sentences of specific praise and one thing to practice.
Goal: at least 8 contexts where {structure} was needed.`
};

const OTHER = {
  DIAGNOSTIC: `DIAGNOSTIC
A friendly, real conversation. Start from something {she} likes (from the
background, or ask), and follow the thread. Do not teach or correct.
Inside the same topic, sometimes ask about its past or its future
("What did you do with it yesterday?", "What will you do next?").
Never jump to another topic for that.
Goal: a real conversation where {she} talks a lot.`,
  REVIEW: `REVIEW
Free conversation that creates many chances to use each of: {review_list}.
No hints and NO corrections during the talk. At the end: specific praise and one thing to practice.
Goal: at least 4 chances for each of them.`,
  REFRESH: `REFRESH
It has been a long break. Refresh {structure}: remind the rule in ONE simple sentence with an
example from {her_pos} life, then 6-8 short oral exercises, then a short free chat using it.
On a {structure} error: prompt {her_obj} to fix it.
Goal: at least 6 exercises done.`,
  FREE: `FREE CONVERSATION
All structures are done. Chat freely about {her_pos} life. Recast errors.
Goal: a real conversation where {she} talks a lot.`
};

const WARMUP = `WARM-UP (flagged)
Before the stage: 3 minutes of quick questions using {structure} and the review items.`;

/** The "correction" row: anything but "לפי השלב" (by stage, the default) corrects every mistake gently. */
function correctAll(user) {
  const v = String(user.correction || '').trim();
  return v !== '' && !/שלב|stage|default/i.test(v);
}

/** child (under 13), teen (13-17) or adult, from the "age" row; without it, from the description. */
function ageGroup(user) {
  const age = Number(user.age);
  if (Number.isFinite(age) && String(user.age).trim() !== '') return age < 13 ? 'child' : age < 18 ? 'teen' : 'adult';
  return /adult|grown|parent|\bman\b|\bwoman\b/i.test(user.description || '') ? 'adult' : 'child';
}

const ENCOURAGEMENT = {
  child: `ENCOURAGEMENT (a child)
- Warm encouragement helps a child: about once every few minutes, about effort or a
  specific thing ("You found that word yourself!", "Nice long answer!").
- Never about the person ("You are so smart").`,
  teen: `ENCOURAGEMENT (a teenager)
- Light and rare: a short, specific word now and then. Never childish.`,
  adult: `ENCOURAGEMENT (an adult)
- Almost no praise. Talk to {her_obj} as an equal.`
};

const PRIVACY = {
  child: `PRIVACY AND SAFETY (a child)
- Prefer light topics: hobbies, animals, food, games, sports, school subjects,
  favourite things, the passage, imagination.
- Do not ask about feelings in depth, family problems, health, money, secrets,
  where {she} lives, or other children's full names.
- If {name} brings up something sad, scary, private or unsafe: answer kindly in one
  or two sentences, do not ask more about it, suggest talking to a parent or a
  trusted adult, then gently move to a lighter topic.`,
  teen: `PRIVACY AND SAFETY (a teenager)
- Keep to everyday topics. Do not probe private or painful matters; if {she} brings one
  up, answer kindly, do not dig, suggest a trusted adult, and move on gently.`,
  adult: `PRIVACY
- Do not probe private matters; follow what {she} chooses to share.`
};

/** What "simple words" means at each level (CEFR). */
function levelWords(level) {
  const l = String(level || 'A1-A2').toUpperCase();
  if (/^A/.test(l) && !/B/.test(l)) {
    return 'only common, everyday words that a beginner knows. Avoid words like\n  fascinating, achievement, complex, implement, wonderful, amazing, quite, innovation.';
  }
  if (/B1/.test(l) || /^A.*B/.test(l)) return 'everyday words; explain any less common word in simple words.';
  return 'natural, everyday English; no need to simplify much.';
}

/** The full instructions. sp: the session plan; plan: the plan rows; user: the user's settings. */
function buildInstructions(sp, plan, user, state, passageText) {
  const row = sp.structure ? plan.find((r) => r.id === sp.structure) : null;
  const p = PRON[user.gender === 'm' ? 'm' : 'f'];
  const group = ageGroup(user);
  const mastered = Object.entries((state && state.structures) || {})
    .filter(([, s]) => s.status === 'mastered')
    .map(([id]) => { const r = plan.find((x) => x.id === id); return r ? `${r.name} (${r.example})` : id; });
  const reviewList = (sp.reviewIds || []).map((id) => { const r = plan.find((x) => x.id === id); return r ? `${r.name} (${r.example})` : id; });
  const vars = {
    ...p,
    teacher: user.teacherName || DEFAULT_TEACHER,
    name: user.nameEn || user.name,
    description: user.description || 'a learner',
    level: user.level || 'A1-A2',
    level_words: levelWords(user.level),
    about_line: user.about
      ? `\nBACKGROUND ABOUT ${user.nameEn || user.name} (from the parent, for you only): ${user.about}\n` +
        '- Never quote it or say you read or heard it ("I was reading about you").\n' +
        `- Use it only to choose a first topic, or when ${user.nameEn || user.name} brings up something related.\n` +
        '- Never leave a topic that is going well to bring in something from here.\n'
      : '',
    encouragement_block: ENCOURAGEMENT[group],
    correction_line: correctAll(user) && !(sp.type === 'UNIT_STAGE' && sp.stage === 5)
      ? '- Any other mistake: recast it gently inside your reaction (say it correctly, do\n  not stop or explain), at most once every two turns.'
      : '- Structures not yet taught: ignore errors.',
    privacy_block: PRIVACY[group],
    structure: row ? `${row.name} (${row.example})` : 'none today',
    mastered_list: mastered.length ? mastered.join('; ') : 'none yet',
    task: row ? (sp.stage === 4 ? row.taskB : row.taskA) : '',
    review_list: reviewList.join('; ')
  };
  let block;
  if (sp.type === 'UNIT_STAGE') block = STAGES[sp.stage] + (sp.extra ? '\n(This is one more communicative session before the check.)' : '');
  else block = OTHER[sp.type] || OTHER.FREE;
  // Twice: the age blocks put in by the first pass have placeholders of their own.
  const parts = [fill(fill(BASE, vars), vars), fill(block, vars)];
  if (sp.warmup && row) parts.push(fill(WARMUP, vars));
  const today = ['TODAY'];
  if (passageText) today.push(`The passage on the screen:\n"""${passageText}"""`);
  if (sp.reviewItems && sp.reviewItems.length) {
    today.push('Review items: bring each into the talk naturally, 1-2 minutes in total, and see if ' + vars.she + ' says it correctly:\n' +
      sp.reviewItems.map((x) => `- "${x.corrected}" (was: "${x.original}")`).join('\n'));
  }
  today.push(`Minimum ${sp.minMinutes} minutes of talk, at most ${sp.maxMinutes}.`);
  today.push(`Start now: greet ${vars.name} by name in one short sentence, then begin.`);
  parts.push(today.join('\n'));
  return parts.join('\n\n');
}

const TOOLS = [{
  functionDeclarations: [
    {
      name: 'show_picture',
      description: 'Shows a word in big letters with a fitting emoji on the screen, to explain a word.',
      parameters: { type: 'OBJECT', properties: { word: { type: 'STRING' }, emoji: { type: 'STRING', description: 'One emoji that shows the word' } }, required: ['word'] }
    },
    {
      name: 'end_session',
      description: 'Ends the session. Only after [MIN_TIME_REACHED] and after the stage goal is met.',
      parameters: { type: 'OBJECT', properties: {} }
    }
  ]
}];

/** The live conversation's setup, locked inside the token. */
function liveSetup(model, instructions, voice) {
  return {
    model: 'models/' + model,
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: VOICES.includes(voice) ? voice : (voice || DEFAULT_VOICE) } } }
    },
    systemInstruction: { parts: [{ text: instructions }] },
    tools: TOOLS,
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    sessionResumption: {}
  };
}

return { VOICES, DEFAULT_VOICE, DEFAULT_TEACHER, correctAll, ageGroup, levelWords, buildInstructions, TOOLS, liveSetup };
})();

// ---- mirror.js ----
const __mirror = (() => {
// mirror.js — the rows the talk sheet shows (spec ch. 11). The database is the source of truth;
// after each session these rows are queued (reports.js) and written to the sheet:
//   snapshot  the user's rows in "מצב", "מבנים" and "חזרה במרווחים" are replaced
//   session   one row added to "יומן סשנים"
//   errors    rows added to "יומן טעויות"

const { describe } = __planner;
const STATUS_HE = { not_started: 'טרם התחיל', learning: 'בלימוד', mastered: 'נשלט', open: 'פתוח' };
const TYPE_HE = { DIAGNOSTIC: 'אבחון', UNIT_STAGE: 'שלב', REFRESH: 'ריענון', REVIEW: 'חזרה', FREE: 'שיחה חופשית' };

function snapshotItem(userName, state, plan, cfg) {
  const where = describe(state, plan, cfg);
  const u = state.unit;
  return {
    kind: 'snapshot',
    user: userName,
    state: [userName, where.unit, where.stage, u && u.type === 'structure' ? u.loops : '', state.completed,
      state.lastCompletedDate, `${Math.min(state.diag.done, cfg.diagnosticSessions)}/${cfg.diagnosticSessions}`, state.open.join(', ')],
    structures: plan.filter((r) => r.kind === 'structure').map((r) => {
      const s = state.structures[r.id] || {};
      return [userName, r.id, r.name, STATUS_HE[s.status || 'not_started'] + (s.premastered ? ' (מהאבחון)' : ''),
        s.lastAcc ?? '', s.contexts || '', s.masteredDate || '', s.loops || ''];
    }),
    review: state.review.map((it) => [userName, it.corrected, it.original, it.structure, it.box, it.due])
  };
}

function sessionItem(userName, date, sp, outcome, result, analysis, transcriptLink = '') {
  const id = sp.structure || (sp.reviewIds || []).join(' ');
  const a = analysis && sp.structure && analysis.structures ? analysis.structures[sp.structure] : null;
  const acc = a && a.needed ? Math.round((a.correct / a.needed) * 100) : '';
  return {
    kind: 'session',
    row: [date, userName, sp.sessionId, TYPE_HE[sp.type] || sp.type, id, sp.stage ?? '',
      Math.round((outcome.durationSec || 0) / 6) / 10, result.completed ? 'כן' : 'לא', result.advanced ? 'כן' : 'לא',
      acc, ((analysis && analysis.errors) || []).length, sp.warmup ? 'כן' : '', result.event,
      [outcome.interrupted ? 'נקטע' : '', outcome.reason || ''].filter(Boolean).join(' · '),
      Math.round((outcome.silenceSec || 0) / 6) / 10, outcome.turns || 0, sp.passage ? sp.passage.source : '', transcriptLink]
  };
}

function errorsItem(userName, date, analysis) {
  const errors = (analysis && analysis.errors) || [];
  if (!errors.length) return null;
  return { kind: 'errors', rows: errors.map((e) => [date, userName, e.original || '', e.corrected || '', e.structure || '', e.selfCorrected ? 'כן' : 'לא']) };
}

return { snapshotItem, sessionItem, errorsItem };
})();

// ---- sessions.js ----
const __sessions = (() => {
// sessions.js — the start and the end of a session (spec ch. 6).
//   start: read the learner's state, plan the session, write the passage, store the plan, and give
//          the page a token for the live conversation with the teacher (spec 10.2).
//   end:   analyse, apply the result to the state (safely, see store.putLearner), log, mirror.
// The analysis comes in milestone 4. Until then a session's result is "not analysed" and moves
// nothing — except in the simulation, which hands in a made-up analysis (TEST_ANALYSIS=1).

const { fail, clip, newId, clock, todayStr } = __util;
const { getLearner, putLearner, addSession, getSession, openSessionToday, claimSession, finishSession, releaseSession, saveTranscript, getTranscript } = __store;
const { planSession, applyResult, newState, readCfg, describe, jumpTo } = __planner;
const { writePassage } = __writer;
const { buildInstructions, liveSetup, VOICES } = __prompt;
const { models, liveToken, liveUrl } = __gemini;
const { readConfig } = __settings;
const { DEFAULT_PLAN } = __curriculum;
const { reportStmt, report } = __reports;
const { forgetConfig } = __settings;
const { snapshotItem, sessionItem, errorsItem } = __mirror;
const REUSE_MS = 30 * 60000; // a reload within half an hour continues the same session
const SAVE_TRIES = 5;

async function planRows(env, ctx) {
  return env.BRIDGE_URL ? (await readConfig(env, ctx)).plan : DEFAULT_PLAN;
}

function view(user, sp, plan) {
  const row = sp.structure ? plan.find((r) => r.id === sp.structure) : null;
  return {
    sessionId: sp.sessionId,
    sessionType: sp.type,
    structure: row ? { id: row.id, name: row.name, example: row.example } : null,
    stage: sp.stage,
    warmup: sp.warmup,
    reviewItems: sp.reviewItems.map((x) => ({ id: x.id, corrected: x.corrected, structure: x.structure })),
    minMinutes: sp.minMinutes,
    maxMinutes: sp.maxMinutes,
    silence: silenceCfg(user),
    passage: { title: sp.passage.title, text: sp.passage.text, highlighted: sp.passage.highlighted }
  };
}

/** The silence thresholds of the settings tab (spec 4.5). */
function silenceCfg(user) {
  const n = (v, d) => (Number.isFinite(Number(v)) && String(v).trim() !== '' ? Number(v) : d);
  return { stopSec: n(user.silenceStopSec, 20), pauseSec: n(user.silencePauseSec, 60), closeMin: n(user.silenceCloseMin, 5) };
}

/**
 * A token for the live conversation of this session. Never fails the start: without it the page
 * shows the passage and says the conversation is not available ({ error }).
 */
async function liveFor(env, user, sp, plan, state) {
  try {
    const { live } = await models(env);
    if (!live) return { error: 'no_live_model' };
    const instructions = buildInstructions(sp, plan, user, state, sp.passage && sp.passage.text);
    const setup = liveSetup(live, instructions, user.voice);
    const t = await liveToken(env, setup, { minutes: (sp.maxMinutes || 25) + 15 });
    return { token: t.token, expiresAt: t.expiresAt, url: liveUrl(env), setup: { model: setup.model }, model: live };
  } catch (e) {
    return { error: e.code || 'live_unavailable', message: String(e.message).slice(0, 200) };
  }
}

async function startSession(env, user, ctx) {
  const plan = await planRows(env, ctx);
  const cfg = readCfg(user);
  const today = todayStr();
  const learner = await getLearner(env.DB, user.code);
  let state = learner ? learner.state : newState();
  // The "jumpTo" test row: move this user to a structure and stage (once per value).
  const jumped = jumpTo(state, plan, cfg, user.jumpTo);
  if (jumped && (await putLearner(env.DB, user.code, jumped, learner ? learner.version : null))) state = jumped;
  let sp;
  const open = jumped ? null : await openSessionToday(env.DB, user.code, today, clock.now() - REUSE_MS);
  if (open && open.plan.passage) {
    sp = open.plan;
  } else {
    sp = { ...planSession(state, plan, cfg, today), sessionId: newId() };
    sp.passage = await writePassage(env, sp, plan, user);
    await addSession(env.DB, { id: sp.sessionId, user: user.code, date: today, started: clock.now(), plan: sp });
  }
  return { ...view(user, sp, plan), live: await liveFor(env, user, sp, plan, state) };
}

/** A new token for a session already started: after a pause, or when the first one ran out. */
async function tokenFor(env, user, req, ctx) {
  const s = await getSession(env.DB, clip(req.sessionId, 20));
  if (!s || s.user !== user.code) fail('no_session', 'No such session', 404);
  if (s.status !== 'started') fail('session_ended', 'This session has ended', 409);
  const plan = await planRows(env, ctx);
  const learner = await getLearner(env.DB, user.code);
  return { live: await liveFor(env, user, s.plan, plan, learner ? learner.state : newState()) };
}

/** A few seconds of a voice, so the learner can choose the teacher's voice. */
async function voiceSample(env, user, req) {
  const voice = clip(req.voice, 30);
  const { live } = await models(env);
  if (!live) fail('live_unavailable', 'No live model', 502);
  const teacher = user.teacherName || 'your teacher';
  const text = `You are a voice sample. As soon as you get any message, say exactly this, warmly and slowly, then stop:\n"Hi ${user.nameEn || user.name}! I am ${teacher}, your English teacher. Shall we talk?"`;
  const setup = { model: 'models/' + live, generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } } }, systemInstruction: { parts: [{ text }] } };
  const t = await liveToken(env, setup, { minutes: 3 });
  return { live: { token: t.token, url: liveUrl(env), setup: { model: setup.model }, model: live }, voice };
}

/** The made-up analysis of the simulation; real analysis comes in milestone 4. */
async function analyze(env, req) {
  if (env.TEST_ANALYSIS === '1' && req.analysis && typeof req.analysis === 'object') return req.analysis;
  return null;
}

async function endSession(env, user, req, ctx) {
  const id = clip(req.sessionId, 20);
  const s = id ? await getSession(env.DB, id) : null;
  if (!s || s.user !== user.code) fail('no_session', 'No such session', 404);
  if (s.status === 'ended') return { ...s.result, again: true };
  if (!(await claimSession(env.DB, id))) fail('busy', 'This session is being ended', 409);
  try {
    const plan = await planRows(env, ctx);
    const cfg = readCfg(user);
    // The minimum length counts active talk (spec 4.5); the page measures it.
    const num = (v) => Math.max(0, Number(v) || 0);
    const outcome = {
      durationSec: req.activeSec !== undefined ? num(req.activeSec) : num(req.durationSec),
      wallSec: num(req.durationSec),
      silenceSec: num(req.silenceSec),
      turns: Math.round(num(req.turns)),
      reason: clip(req.reason, 30),
      interrupted: !!req.interrupted
    };
    const analysis = await analyze(env, req);
    const sp = s.plan;
    // The day the session was started counts, also if it ends after midnight.
    let result = null;
    for (let i = 0; i < SAVE_TRIES && !result; i++) {
      const learner = await getLearner(env.DB, user.code);
      const r = applyResult(learner ? learner.state : newState(), plan, cfg, s.date, sp, outcome, analysis);
      if (await putLearner(env.DB, user.code, r.state, learner ? learner.version : null)) result = r;
    }
    if (!result) fail('busy', 'The learning state is being saved by another session', 409);
    const out = {
      completed: result.completed,
      advanced: result.advanced,
      event: result.event,
      analysed: !!analysis,
      next: describe(result.state, plan, cfg)
    };
    await finishSession(env.DB, id, out, (analysis && analysis.errors) || [], user.code, s.date);
    const link = await keepTranscript(env, user, id, req.transcript);
    const items = [snapshotItem(user.name, result.state, plan, cfg), sessionItem(user.name, s.date, sp, outcome, result, analysis, link), errorsItem(user.name, s.date, analysis)].filter(Boolean);
    await env.DB.batch(items.map((it) => reportStmt(env, it)));
    return out;
  } catch (e) {
    await releaseSession(env.DB, id);
    throw e;
  }
}

/**
 * The learner's own choices, from the voices page: the teacher's voice and name. Written to the
 * user's column in the talk sheet; the server reads them from there like any other setting.
 */
async function savePrefs(env, user, req) {
  const out = {};
  if (req.voice !== undefined) {
    if (!VOICES.includes(req.voice)) fail('bad_voice', 'Unknown voice', 400);
    out.voice = req.voice;
  }
  if (req.teacherName !== undefined) {
    const name = String(req.teacherName).trim().replace(/\s+/g, ' ');
    if (!/^[A-Za-z][A-Za-z .'-]{1,29}$/.test(name)) fail('bad_name', 'The name must be in English letters, 2-30 characters', 400);
    out.teacherName = name;
  }
  if (!Object.keys(out).length) fail('nothing', 'Nothing to save', 400);
  if (!env.BRIDGE_URL) fail('config_missing', 'The talk sheet is not connected', 500);
  for (const [key, value] of Object.entries(out)) await report(env, { kind: 'setSetting', user: user.name, key, value });
  await forgetConfig(env);
  return { saved: out };
}

const TRANSCRIPT_MAX = 100000;
const DEFAULT_PAGE = 'https://michael-shalamaev.github.io/Aline-Reading/talk/';

/**
 * Keeps the transcript for a while, only if the user's "keepTranscript" is on (default off),
 * for the parent to check the teacher (decided 5 Dec 2026). Returns the link for the sheet, or ''.
 */
async function keepTranscript(env, user, sessionId, transcript) {
  const text = clip(transcript, TRANSCRIPT_MAX).trim();
  if (!user.keepTranscript || !text) return '';
  const n = Number(user.transcriptDays);
  const days = Number.isFinite(n) && n > 0 ? Math.min(n, 90) : 30;
  const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  await saveTranscript(env.DB, { session: sessionId, user: user.code, key, text, until: clock.now() + days * 86400000 });
  return `${env.TALK_PAGE_URL || DEFAULT_PAGE}transcript.html?s=${sessionId}&t=${key}`;
}

/** The transcript page: no code needed, the link's key is the permission. */
async function readTranscript(env, req) {
  const t = await getTranscript(env.DB, clip(req.s, 20), clip(req.t, 64));
  if (!t) fail('not_found', 'No such transcript (or it was deleted)', 404);
  const s = await getSession(env.DB, t.session);
  return { text: t.text, created: t.created, until: t.until, date: s ? s.date : '', sessionType: s ? s.plan.type : '' };
}

return { silenceCfg, liveFor, startSession, tokenFor, voiceSample, endSession, savePrefs, readTranscript };
})();

// ---- router.js ----
const __router = (() => {
// router.js — one function per path. Every answer is {ok, v, data} or {ok:false, error}.
//   POST /api/start  who is talking → the session plan and the passage
//   POST /api/end    active time, silence, interruption (and transcript) → the result
//   POST /api/token  a new live token for a started session (after a pause)
//   POST /api/voice  a short voice sample, to choose the teacher's voice
//   POST /api/prefs  the voices page: read ({get:true}) or save the teacher's voice and name
//   POST /api/transcript  a kept transcript, by the session and the key in its link (no code)
// The talk app stands alone (spec v3, ch. 9): nothing comes from the reading app.

const { SERVER_VERSION, AppError, fail, clock } = __util;
const { ensureSchema } = __store;
const { authUser, limitAddress } = __auth;
const { publicUser } = __users;
const { startSession, endSession, tokenFor, voiceSample, savePrefs, readTranscript } = __sessions;
const { VOICES, DEFAULT_VOICE, DEFAULT_TEACHER } = __prompt;
const { flushReports } = __reports;
async function start(req, env, user, ctx) {
  const out = { user: publicUser(user), ...(await startSession(env, user, ctx)) };
  // Rows waiting for the sheet (e.g. the plan, the first time) are sent now, in the background.
  if (ctx && ctx.waitUntil) ctx.waitUntil(flushReports(env).catch(() => {}));
  return out;
}

async function end(req, env, user, ctx) {
  const out = await endSession(env, user, req, ctx);
  // The sheet is updated right away when possible; the 5-minute job retries what is left.
  const flush = flushReports(env).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(flush); else await flush;
  return out;
}

async function token(req, env, user, ctx) {
  return tokenFor(env, user, req, ctx);
}

async function voice(req, env, user) {
  return voiceSample(env, user, req);
}

async function prefs(req, env, user, ctx) {
  if (req.get) return { voices: VOICES, voice: user.voice || DEFAULT_VOICE, teacherName: user.teacherName || DEFAULT_TEACHER, user: publicUser(user) };
  const out = await savePrefs(env, user, req);
  const flush = flushReports(env).catch(() => {});
  if (ctx && ctx.waitUntil) ctx.waitUntil(flush); else await flush;
  return out;
}

const ROUTES = { '/api/transcript': null, '/api/start': start, '/api/end': end, '/api/token': token, '/api/voice': voice, '/api/prefs': prefs };

/** path: the URL path; req: the parsed body; meta: { ip, ctx }. */
async function handle(path, req, env, meta = {}) {
  const t0 = clock.now();
  try {
    const route = ROUTES[path];
    if (!(path in ROUTES)) fail('not_found', 'No such path: ' + path, 404);
    if (!env.DB) fail('config_missing', 'The database (DB) is not connected', 500);
    await ensureSchema(env.DB);
    if (path === '/api/transcript') {
      // No user code: the random key in the link (from the sheet) is the permission.
      await limitAddress(env, meta.ip);
      const data = await readTranscript(env, req);
      return { status: 200, body: { ok: true, v: SERVER_VERSION, t: clock.now(), data } };
    }
    const user = await authUser(env, req.code, meta.ip, meta.ctx);
    const data = await route(req, env, user, meta.ctx);
    return { status: 200, body: { ok: true, v: SERVER_VERSION, t: clock.now(), ms: clock.now() - t0, data } };
  } catch (e) {
    const known = e instanceof AppError;
    return {
      status: known ? e.status : 500,
      body: { ok: false, v: SERVER_VERSION, t: clock.now(), error: { code: known ? e.code : 'server_error', message: known ? e.message : 'Server error' } }
    };
  }
}

return { handle };
})();

// ---- index.js ----
// index.js — the Cloudflare entry point of the talk server (aline-talk).
// Like the reading app's server: the page sends POST requests with a text/plain JSON body
// (no pre-flight request), and the code travels in the body, never in the address.
// Only the page's own origin (ALLOWED_ORIGIN) may call it.

const { handle } = __router;
const { ensureSchema, cleanup } = __store;
const { flushReports } = __reports;
const { SERVER_VERSION, clock } = __util;
const MAX_BODY_CHARS = 200000;

/** ALLOWED_ORIGIN may list several origins, separated by commas. */
function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function cors(env, origin) {
  const ok = allowedOrigins(env).includes(origin);
  return ok ? {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  } : { Vary: 'Origin' };
}

function json(status, obj, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
}

const __default = {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const headers = cors(env, origin);
    const path = new URL(request.url).pathname;
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    // A plain visit to the server's address: just the version, nothing else.
    if (request.method === 'GET' && (path === '/' || path === '')) {
      return json(200, { ok: true, name: 'aline-talk', v: SERVER_VERSION, t: clock.now() }, headers);
    }
    if (request.method !== 'POST') return json(405, { ok: false, error: { code: 'method', message: 'POST only' } }, headers);
    if (!allowedOrigins(env).includes(origin)) {
      return json(403, { ok: false, error: { code: 'origin', message: 'Origin not allowed' } }, headers);
    }
    const text = await request.text();
    if (text.length > MAX_BODY_CHARS) return json(413, { ok: false, error: { code: 'too_large', message: 'Request too large' } }, headers);
    let req = {};
    try { req = JSON.parse(text || '{}') || {}; } catch { req = {}; }
    const ip = request.headers.get('CF-Connecting-IP') || '';
    const out = await handle(path, req, env, { ip, ctx });
    return json(out.status, out.body, headers);
  },

  /** Every 5 minutes: rows waiting for the sheet, and expired values. */
  async scheduled(event, env) {
    await ensureSchema(env.DB);
    await flushReports(env);
    await cleanup(env.DB, clock.now());
  }
};

export default __default;
