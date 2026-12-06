// sessions.js — the start and the end of a session (spec ch. 6).
//   start: read the learner's state, plan the session, write the passage, store the plan, and give
//          the page a token for the live conversation with the teacher (spec 10.2).
//   end:   analyse, apply the result to the state (safely, see store.putLearner), log, mirror.
// The analysis comes in milestone 4. Until then a session's result is "not analysed" and moves
// nothing — except in the simulation, which hands in a made-up analysis (TEST_ANALYSIS=1).

import { fail, clip, newId, clock, todayStr } from './util.js';
import { getLearner, putLearner, addSession, getSession, openSessionToday, claimSession, finishSession, releaseSession, saveTranscript, getTranscript } from './store.js';
import { planSession, applyResult, newState, readCfg, describe, jumpTo } from './planner.js';
import { writePassage } from './writer.js';
import { buildInstructions, liveSetup, VOICES } from './prompt.js';
import { models, liveToken, liveUrl } from './gemini.js';
import { readConfig } from './settings.js';
import { DEFAULT_PLAN } from './curriculum.js';
import { reportStmt, report } from './reports.js';
import { forgetConfig } from './settings.js';
import { snapshotItem, sessionItem, errorsItem } from './mirror.js';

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
export function silenceCfg(user) {
  const n = (v, d) => (Number.isFinite(Number(v)) && String(v).trim() !== '' ? Number(v) : d);
  return { stopSec: n(user.silenceStopSec, 20), pauseSec: n(user.silencePauseSec, 60), closeMin: n(user.silenceCloseMin, 5) };
}

/**
 * A token for the live conversation of this session. Never fails the start: without it the page
 * shows the passage and says the conversation is not available ({ error }).
 */
export async function liveFor(env, user, sp, plan, state) {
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

export async function startSession(env, user, ctx) {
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
export async function tokenFor(env, user, req, ctx) {
  const s = await getSession(env.DB, clip(req.sessionId, 20));
  if (!s || s.user !== user.code) fail('no_session', 'No such session', 404);
  if (s.status !== 'started') fail('session_ended', 'This session has ended', 409);
  const plan = await planRows(env, ctx);
  const learner = await getLearner(env.DB, user.code);
  return { live: await liveFor(env, user, s.plan, plan, learner ? learner.state : newState()) };
}

/** A few seconds of a voice, so the learner can choose the teacher's voice. */
export async function voiceSample(env, user, req) {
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

export async function endSession(env, user, req, ctx) {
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
export async function savePrefs(env, user, req) {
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
export async function readTranscript(env, req) {
  const t = await getTranscript(env.DB, clip(req.s, 20), clip(req.t, 64));
  if (!t) fail('not_found', 'No such transcript (or it was deleted)', 404);
  const s = await getSession(env.DB, t.session);
  return { text: t.text, created: t.created, until: t.until, date: s ? s.date : '', sessionType: s ? s.plan.type : '' };
}
