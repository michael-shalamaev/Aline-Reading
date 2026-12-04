// Built by talk-worker/build.mjs from talk-worker/src — do not edit here; edit the sources.

// ---- util.js ----
const __util = (() => {
// util.js — shared helpers for the talk server (aline-talk).
// This server is separate from the reading app's server: nothing here is shared with worker/.

const SERVER_VERSION = '0.1.0';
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
// store.js — the talk server's own D1 database (named "talk", bound as DB).
// Milestone 1 needs only the request counter. The learning state comes in milestone 2.

let schemaReady = false;

async function ensureSchema(db) {
  if (schemaReady) return;
  await db.prepare(
    'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, until INTEGER NOT NULL)'
  ).run();
  schemaReady = true;
}

/** For tests: a fresh database needs the schema again. */
function resetSchemaFlag() {
  schemaReady = false;
}

/** Adds one to a counter that lives until the given time, and returns the new count. */
async function bump(db, key, until) {
  const row = await db.prepare(
    "INSERT INTO kv (k, v, until) VALUES (?, '1', ?) ON CONFLICT(k) DO UPDATE SET v = CAST(CAST(v AS INTEGER) + 1 AS TEXT) RETURNING v"
  ).bind(key, until).first();
  return Number(row.v);
}

/** Removes counters that have expired. */
async function cleanup(db, now) {
  await db.prepare('DELETE FROM kv WHERE until < ?').bind(now).run();
}

return { ensureSchema, resetSchemaFlag, bump, cleanup };
})();

// ---- users.js ----
const __users = (() => {
// users.js — the ONE place that knows where the users and their details come from.
// Milestone 1: the secret TALK_CODES, a JSON list such as
//   [{"code":"...","name":"אלין","nameEn":"Alin"},{"code":"...","name":"אבא","nameEn":"Dad"}]
// name: shown on the page (Hebrew). nameEn: used in the English passage and by the teacher.
// Milestone 2: the settings tab of the talk sheet (its own sheet, not the reading app's).
// When the two sheets are merged in phase 2 (spec v3, ch. 16), only this file changes.

const { fail } = __util;
/** All users, as [{ code, name, nameEn, active }]. */
function readUsers(env) {
  let list;
  try {
    list = JSON.parse(env.TALK_CODES || '[]');
  } catch {
    fail('config_missing', 'TALK_CODES is not valid JSON', 500);
  }
  if (!Array.isArray(list)) fail('config_missing', 'TALK_CODES must be a list', 500);
  return list
    .filter((u) => u && u.code && u.name)
    .map((u) => ({
      code: String(u.code).trim(),
      name: String(u.name).trim(),
      nameEn: String(u.nameEn || u.name).trim(),
      active: u.active !== false
    }));
}

/** The user this code belongs to, or null. */
function findUser(env, code) {
  const c = String(code || '').trim();
  if (!c) return null;
  return readUsers(env).find((u) => u.code === c) || null;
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

async function authUser(env, code, ip) {
  await check(env, 'ip_' + (ip || 'unknown'));
  const user = findUser(env, code);
  if (!user) fail('unauthorized', 'Unknown or missing code', 401);
  if (!user.active) fail('inactive', 'This user is not active', 403);
  await check(env, 'user_' + user.code);
  return user;
}

return { authUser };
})();

// ---- sample.js ----
const __sample = (() => {
// sample.js — milestone 1 only: a fixed passage, so the whole path (page → server → page)
// works before Gemini writes real passages in milestone 2. The user is the hero (spec ch. 7):
// {name} is replaced with the user's English name.

const SAMPLE_PASSAGE = {
  title: 'A Day at Home',
  text: '{name} is at home today. It is a sunny morning and the sky is blue. ' +
    'The kitchen is warm and the breakfast is on the table. ' +
    '"Where are my shoes?" {name} asks. The shoes are under the bed! ' +
    'The family is in the living room. They are happy and a little bit noisy. ' +
    '"Are you ready?" Mom asks. "Yes, I am ready!" says {name}. ' +
    'The park is near the house, and the friends are there. It is a good day.',
  structure: 'to be (present): am / is / are'
};

/** The sample passage with the user as the hero. */
function samplePassage(nameEn) {
  return { ...SAMPLE_PASSAGE, text: SAMPLE_PASSAGE.text.split('{name}').join(nameEn) };
}

return { SAMPLE_PASSAGE, samplePassage };
})();

// ---- router.js ----
const __router = (() => {
// router.js — one function per path. Every answer is {ok, v, data} or {ok:false, error}.
//   POST /api/start  who is talking → the session plan
//   POST /api/end    the transcript and the duration → acknowledged
// Milestone 1: /api/start returns a fixed passage and no token; /api/end stores nothing.
// The talk app stands alone (spec v3, ch. 9): nothing comes from the reading app.

const { SERVER_VERSION, AppError, fail, clip, newId, clock } = __util;
const { ensureSchema } = __store;
const { authUser } = __auth;
const { publicUser } = __users;
const { samplePassage } = __sample;
const MAX_TRANSCRIPT_CHARS = 100000;

async function start(req, env, user) {
  return {
    sessionId: newId(),
    user: publicUser(user),
    sessionType: 'SKELETON',
    passage: samplePassage(user.nameEn),
    minMinutes: 8,
    maxMinutes: 20,
    token: null
  };
}

async function end(req) {
  const transcript = clip(req.transcript, MAX_TRANSCRIPT_CHARS);
  return { received: true, sessionId: clip(req.sessionId, 20), chars: transcript.length, durationSec: Math.max(0, Number(req.durationSec) || 0) };
}

const ROUTES = { '/api/start': start, '/api/end': end };

/** path: the URL path; req: the parsed body; meta: { ip }. */
async function handle(path, req, env, meta = {}) {
  const t0 = clock.now();
  try {
    const route = ROUTES[path];
    if (!route) fail('not_found', 'No such path: ' + path, 404);
    if (!env.DB) fail('config_missing', 'The database (DB) is not connected', 500);
    await ensureSchema(env.DB);
    const user = await authUser(env, req.code, meta.ip);
    const data = await route(req, env, user);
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
  async fetch(request, env) {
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
    const out = await handle(path, req, env, { ip });
    return json(out.status, out.body, headers);
  },

  async scheduled(event, env) {
    await ensureSchema(env.DB);
    await cleanup(env.DB, clock.now());
  }
};

export default __default;
