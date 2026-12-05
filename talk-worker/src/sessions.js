// sessions.js — the start and the end of a session (spec ch. 6).
//   start: read the learner's state, plan the session, store the plan, return what the page shows.
//   end:   analyse, apply the result to the state (safely, see store.putLearner), log, mirror.
// The analysis comes in milestone 4. Until then a session's result is "not analysed" and moves
// nothing — except in the simulation, which hands in a made-up analysis (TEST_ANALYSIS=1).

import { fail, clip, newId, clock, todayStr } from './util.js';
import { getLearner, putLearner, addSession, getSession, openSessionToday, claimSession, finishSession, releaseSession } from './store.js';
import { planSession, applyResult, newState, readCfg, describe } from './planner.js';
import { passageFor } from './passages.js';
import { readConfig } from './settings.js';
import { DEFAULT_PLAN } from './curriculum.js';
import { reportStmt } from './reports.js';
import { snapshotItem, sessionItem, errorsItem } from './mirror.js';

const REUSE_MS = 30 * 60000; // a reload within half an hour continues the same session
const SAVE_TRIES = 5;

async function planRows(env, ctx) {
  return env.BRIDGE_URL ? (await readConfig(env, ctx)).plan : DEFAULT_PLAN;
}

function view(user, sp, plan) {
  const row = sp.structure ? plan.find((r) => r.id === sp.structure) : null;
  const highlight = sp.type === 'UNIT_STAGE' && sp.stage === 1;
  const passage = passageFor(sp.structure, { nameEn: user.nameEn, gender: user.gender, highlight });
  return {
    sessionId: sp.sessionId,
    sessionType: sp.type,
    structure: row ? { id: row.id, name: row.name, example: row.example } : null,
    stage: sp.stage,
    warmup: sp.warmup,
    reviewItems: sp.reviewItems.map((x) => ({ id: x.id, corrected: x.corrected, structure: x.structure })),
    minMinutes: sp.minMinutes,
    maxMinutes: sp.maxMinutes,
    passage: { title: row ? row.name : 'My week', text: passage.text, highlighted: passage.highlighted },
    token: null
  };
}

export async function startSession(env, user, ctx) {
  const plan = await planRows(env, ctx);
  const cfg = readCfg(user);
  const today = todayStr();
  const open = await openSessionToday(env.DB, user.code, today, clock.now() - REUSE_MS);
  if (open) return view(user, open.plan, plan);
  const learner = await getLearner(env.DB, user.code);
  const sp = { ...planSession(learner ? learner.state : newState(), plan, cfg, today), sessionId: newId() };
  await addSession(env.DB, { id: sp.sessionId, user: user.code, date: today, started: clock.now(), plan: sp });
  return view(user, sp, plan);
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
    const outcome = { durationSec: Math.max(0, Number(req.durationSec) || 0), interrupted: !!req.interrupted };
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
    const items = [snapshotItem(user.name, result.state, plan, cfg), sessionItem(user.name, s.date, sp, outcome, result, analysis), errorsItem(user.name, s.date, analysis)].filter(Boolean);
    await env.DB.batch(items.map((it) => reportStmt(env, it)));
    return out;
  } catch (e) {
    await releaseSession(env.DB, id);
    throw e;
  }
}
