// router.js — one function per path. Every answer is {ok, v, data} or {ok:false, error}.
//   POST /api/start  who is talking → the session plan and the passage
//   POST /api/end    active time, silence, interruption (and transcript) → the result
//   POST /api/token  a new live token for a started session (after a pause)
//   POST /api/voice  a short voice sample, to choose the teacher's voice
//   POST /api/prefs  the voices page: read ({get:true}) or save the teacher's voice and name
//   POST /api/transcript  a kept transcript, by the session and the key in its link (no code)
// The talk app stands alone (spec v3, ch. 9): nothing comes from the reading app.

import { SERVER_VERSION, AppError, fail, clock } from './util.js';
import { ensureSchema } from './store.js';
import { authUser, limitAddress } from './auth.js';
import { publicUser } from './users.js';
import { startSession, endSession, tokenFor, voiceSample, savePrefs, readTranscript } from './sessions.js';
import { VOICES, DEFAULT_VOICE, DEFAULT_TEACHER } from './prompt.js';
import { flushReports } from './reports.js';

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
export async function handle(path, req, env, meta = {}) {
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
