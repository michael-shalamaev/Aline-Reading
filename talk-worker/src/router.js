// router.js — one function per path. Every answer is {ok, v, data} or {ok:false, error}.
//   POST /api/start  who is talking, the story that was read → the session plan
//   POST /api/end    the transcript and the duration → acknowledged
// Milestone 1: /api/start returns a fixed passage and no token; /api/end stores nothing.

import { SERVER_VERSION, AppError, fail, clip, newId, clock } from './util.js';
import { ensureSchema } from './store.js';
import { authUser } from './auth.js';
import { publicUser } from './users.js';
import { SAMPLE_PASSAGE } from './sample.js';

const MAX_STORY_CHARS = 20000;
const MAX_TRANSCRIPT_CHARS = 100000;

/** The story the reading app handed over (contract §2), cleaned. Missing → null. */
export function cleanHandoff(h) {
  if (!h || typeof h !== 'object' || !h.text) return null;
  return {
    title: clip(h.title, 200),
    text: clip(h.text, MAX_STORY_CHARS),
    child: clip(h.child, 100),
    ts: Number(h.ts) || 0
  };
}

async function start(req, env, user) {
  const story = cleanHandoff(req.story);
  return {
    sessionId: newId(),
    user: publicUser(user),
    // The name the reading app sent, when it is not the user this code belongs to.
    // The code decides; the page shows who was recognised.
    otherChild: story && story.child && story.child !== user.name ? story.child : '',
    story: story ? { title: story.title, source: req.storySource === 'sample' ? 'sample' : 'reading' } : null,
    sessionType: 'SKELETON',
    passage: SAMPLE_PASSAGE,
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
export async function handle(path, req, env, meta = {}) {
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
