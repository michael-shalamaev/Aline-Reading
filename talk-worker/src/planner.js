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

export const BOX_INTERVAL = { 1: 1, 2: 3, 3: 7, 4: 15 }; // in completed sessions (spec 4.3)

/** The numbers of the settings tab, with the spec's defaults. */
export function readCfg(s = {}) {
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

export function newState() {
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
export function daysBetween(a, b) {
  if (!a || !b) return 0;
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}

export function minMinutes(cfg, completed) {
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
export function planSession(state, plan, cfg, today) {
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
export function isCompleted(sessionPlan, outcome, analysis) {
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
export function applyResult(state, plan, cfg, today, sp, outcome, analysis) {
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
export function describe(state, plan, cfg = readCfg()) {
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
export function jumpTo(state, plan, cfg, raw) {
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
