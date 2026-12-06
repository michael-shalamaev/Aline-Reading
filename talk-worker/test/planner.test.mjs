// planner.test.mjs — the learning engine, rule by rule (spec ch. 3, 4, 6).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planSession, applyResult, newState, readCfg, minMinutes, daysBetween, BOX_INTERVAL } from '../src/planner.js';
import { DEFAULT_PLAN } from '../src/curriculum.js';
import { PASSAGES, countMarks, passageFor } from '../src/passages.js';

const plan = DEFAULT_PLAN;
const cfg = readCfg({});
const day = (n) => new Date(Date.UTC(2027, 0, 1) + n * 86400000).toISOString().slice(0, 10);

/** One session: plan it, end it with this analysis, return the new state and what happened. */
function run(state, d, analysis, outcome = {}) {
  const sp = planSession(state, plan, cfg, day(d));
  const r = applyResult(state, plan, cfg, day(d), sp, { durationSec: (sp.minMinutes + 1) * 60, interrupted: false, ...outcome }, analysis);
  return { ...r, sp };
}
const ok = (structures = {}, extra = {}) => ({ goalMet: true, structures, errors: [], reviewResults: [], ...extra });

/** A learner past the diagnostic, at structure s01 stage 1. */
function afterDiagnostic() {
  let s = newState();
  s = run(s, 0, ok()).state;
  s = run(s, 1, ok()).state;
  return s;
}
/** Moves the current unit through stages 1–4 on consecutive days. */
function toStage5(s, d0) {
  for (let i = 0; i < 4; i++) s = run(s, d0 + i, ok()).state;
  assert.equal(s.unit.stage, 5);
  return s;
}

test('defaults are the spec\'s, and the minimum length grows with completed sessions (4.4)', () => {
  assert.deepEqual([cfg.baseMinutes, cfg.capMinutes, cfg.passPercent, cfg.retryPercent, cfg.minContexts, cfg.maxLoops, cfg.warmupDays, cfg.refreshDays], [8, 20, 80, 70, 8, 2, 7, 21]);
  assert.equal(minMinutes(cfg, 0), 8);
  assert.equal(minMinutes(cfg, 9), 8);
  assert.equal(minMinutes(cfg, 10), 9);
  assert.equal(minMinutes(cfg, 55), 13);
  assert.equal(minMinutes(cfg, 500), 20);
  assert.equal(readCfg({ baseMinutes: '10', capMinutes: '' }).baseMinutes, 10);
  assert.equal(readCfg({ capMinutes: '' }).capMinutes, 20);
  assert.equal(daysBetween('2027-01-01', '2027-01-11'), 10);
});

test('the plan has 18 structures and 6 reviews, a review after every three', () => {
  assert.equal(plan.filter((r) => r.kind === 'structure').length, 18);
  assert.equal(plan.filter((r) => r.kind === 'review').length, 6);
  plan.forEach((r, i) => assert.equal(r.kind === 'review', (i + 1) % 4 === 0, r.id));
});

test('every structure has a passage with the structure at least 6 times (7.2, stage 1)', () => {
  for (const r of plan.filter((x) => x.kind === 'structure')) {
    assert.ok(PASSAGES[r.id], r.id);
    assert.ok(countMarks(r.id) >= 6, `${r.id}: ${countMarks(r.id)}`);
    const words = passageFor(r.id, { nameEn: 'Alin', gender: 'f' }).text.split(/\s+/).length;
    assert.ok(words >= 45 && words <= 110, `${r.id}: ${words} words`);
  }
  const f = passageFor('s01', { nameEn: 'Alin', gender: 'f', highlight: true });
  assert.match(f.text, /^Alin \[\[is\]\] in her room/);
  const m = passageFor('s01', { nameEn: 'Dad', gender: 'm', highlight: false });
  assert.match(m.text, /^Dad is in his room/);
  assert.doesNotMatch(m.text, /\[\[|\{/);
});

test('the first two sessions are diagnostic; ≥90% with ≥8 contexts is mastered in advance (3.5)', () => {
  let s = newState();
  let r = run(s, 0, ok({ s01: { needed: 6, correct: 6 }, s04: { needed: 5, correct: 3 } }));
  assert.equal(r.sp.type, 'DIAGNOSTIC');
  r = run(r.state, 1, ok({ s01: { needed: 5, correct: 5 }, s04: { needed: 5, correct: 5 }, s02: { needed: 3, correct: 3 } }));
  assert.equal(r.sp.type, 'DIAGNOSTIC');
  s = r.state;
  assert.equal(s.structures.s01.status, 'mastered');   // 11/11
  assert.equal(s.structures.s01.premastered, true);
  assert.notEqual(s.structures.s04 && s.structures.s04.status, 'mastered'); // 8/10 = 80%
  assert.equal(s.unit.id, 's02');                       // s01 skipped
  const next = planSession(s, plan, cfg, day(2));
  assert.deepEqual([next.type, next.structure, next.stage], ['UNIT_STAGE', 's02', 1]);
});

test('a session that was not completed does not advance (4.1)', () => {
  const s = afterDiagnostic();
  for (const [outcome, analysis] of [
    [{ durationSec: 60 }, ok()],                 // too short
    [{ interrupted: true }, ok()],               // cut by a technical problem
    [{}, { ...ok(), goalMet: false }],           // goal of the stage not met
    [{}, null]                                    // no analysis
  ]) {
    const r = run(s, 2, analysis, outcome);
    assert.equal(r.completed, false);
    assert.equal(r.state.unit.stage, 1);
    assert.equal(r.state.completed, s.completed);
  }
});

test('only one completed session a day moves the stage; a second is free practice (4.1)', () => {
  let s = afterDiagnostic();
  const a = run(s, 2, ok());
  assert.equal(a.event, 'stage_up');
  const b = run(a.state, 2, ok({}, { errors: [{ original: 'she are happy', corrected: 'she is happy', structure: 's01' }] }));
  assert.equal(b.completed, true);
  assert.equal(b.advanced, false);
  assert.equal(b.event, 'free_practice');
  assert.equal(b.state.unit.stage, a.state.unit.stage);
  assert.equal(b.state.review.length, 1, 'the mistake is still kept');
});

test('stages 1→5, then ≥80% masters the structure and the next one starts (3.2)', () => {
  let s = toStage5(afterDiagnostic(), 2);
  const r = run(s, 6, ok({ s01: { needed: 10, correct: 8 } }));
  assert.equal(r.event, 'mastered');
  assert.equal(r.state.structures.s01.status, 'mastered');
  assert.equal(r.state.structures.s01.lastAcc, 80);
  assert.deepEqual([r.state.unit.id, r.state.unit.stage], ['s02', 1]);
});

test('70–79%: one more communicative session, then the check again (3.2)', () => {
  let s = toStage5(afterDiagnostic(), 2);
  let r = run(s, 6, ok({ s01: { needed: 10, correct: 7 } }));
  assert.equal(r.event, 'extra');
  const sp = planSession(r.state, plan, cfg, day(7));
  assert.deepEqual([sp.type, sp.stage, sp.extra], ['UNIT_STAGE', 4, true]);
  r = run(r.state, 7, ok());
  assert.equal(r.state.unit.stage, 5);
  // 70–79% a second time is not another extra session: it is a reinforcement loop.
  r = run(r.state, 8, ok({ s01: { needed: 10, correct: 7 } }));
  assert.equal(r.event, 'loop');
  assert.equal(r.state.unit.stage, 3);
});

test('below 70%: reinforcement loops (stages 3–5), and after two loops the structure is left open (3.2)', () => {
  let s = toStage5(afterDiagnostic(), 2);
  let d = 6;
  const fail = ok({ s01: { needed: 10, correct: 6 } });
  for (const loop of [1, 2]) {
    const r = run(s, d++, fail);
    assert.equal(r.event, 'loop');
    assert.equal(r.state.unit.loops, loop);
    assert.equal(r.state.unit.stage, 3);
    s = run(run(r.state, d++, ok()).state, d++, ok()).state; // stages 3, 4
    assert.equal(s.unit.stage, 5);
  }
  const r = run(s, d, fail);
  assert.equal(r.event, 'open');
  assert.equal(r.state.structures.s01.status, 'open');
  assert.deepEqual(r.state.open, ['s01']);
  assert.equal(r.state.unit.id, 's02');
});

test('fewer than 8 contexts: the check does not count and is done again (3.2)', () => {
  const s = toStage5(afterDiagnostic(), 2);
  const r = run(s, 6, ok({ s01: { needed: 7, correct: 7 } }));
  assert.equal(r.event, 'not_counted');
  assert.equal(r.state.unit.stage, 5);
  assert.equal(r.state.structures.s01.status, 'learning');
});

test('the review unit: last three structures plus open ones; an open one that passes is closed, one that fails gets a short unit (3.3)', () => {
  let s = afterDiagnostic();
  let d = 2;
  // s01 left open (three failing checks), s02 and s03 mastered.
  s = toStage5(s, d); d += 4;
  for (let i = 0; i < 3; i++) {
    s = run(s, d++, ok({ s01: { needed: 10, correct: 5 } })).state;
    if (s.unit.id === 's01') s = run(run(s, d++, ok()).state, d++, ok()).state;
  }
  assert.deepEqual(s.open, ['s01']);
  for (const id of ['s02', 's03']) {
    s = toStage5(s, d); d += 4;
    s = run(s, d++, ok({ [id]: { needed: 10, correct: 9 } })).state;
  }
  let sp = planSession(s, plan, cfg, day(d));
  assert.equal(sp.type, 'REVIEW');
  assert.deepEqual(sp.reviewIds, ['s01', 's02', 's03']);
  // Two review sessions; s01 passes over both together → closed.
  s = run(s, d++, ok({ s01: { needed: 5, correct: 4 }, s02: { needed: 5, correct: 5 } })).state;
  const r = run(s, d++, ok({ s01: { needed: 5, correct: 5 }, s02: { needed: 5, correct: 5 }, s03: { needed: 8, correct: 8 } }));
  assert.equal(r.event, 'review_done');
  assert.equal(r.state.structures.s01.status, 'mastered');
  assert.deepEqual(r.state.open, []);
  assert.equal(r.state.unit.id, 's04');
  // The same, but s01 fails in the review → a short unit (from stage 2) before s04.
  const failing = run(s, d, ok({ s01: { needed: 10, correct: 4 } }));
  assert.equal(failing.event, 'review_done');
  assert.deepEqual([failing.state.unit.id, failing.state.unit.stage, failing.state.unit.short], ['s01', 2, true]);
  sp = planSession(failing.state, plan, cfg, day(d + 1));
  assert.deepEqual([sp.type, sp.structure, sp.stage], ['UNIT_STAGE', 's01', 2]);
});

test('breaks: 7+ days adds a warm-up; 21+ days is a refresh one stage back, not below 2 (4.2)', () => {
  let s = afterDiagnostic();
  for (let i = 0; i < 3; i++) s = run(s, 2 + i, ok()).state; // now stage 4, last completed day 4
  assert.equal(s.unit.stage, 4);
  let sp = planSession(s, plan, cfg, day(10));
  assert.deepEqual([sp.type, sp.warmup], ['UNIT_STAGE', false]); // 6 days
  sp = planSession(s, plan, cfg, day(11));
  assert.deepEqual([sp.type, sp.warmup], ['UNIT_STAGE', true]);  // 7 days
  sp = planSession(s, plan, cfg, day(25));
  assert.deepEqual([sp.type, sp.stage, sp.newStage, sp.warmup], ['REFRESH', 4, 3, true]);
  const r = run(s, 25, ok());
  assert.equal(r.event, 'refresh');
  assert.equal(r.state.unit.stage, 3);
  assert.equal(planSession(r.state, plan, cfg, day(26)).type, 'UNIT_STAGE');
  // Stage 2 stays 2; stage 1 stays 1.
  const s2 = run(afterDiagnostic(), 2, ok()).state;
  assert.equal(planSession(s2, plan, cfg, day(40)).newStage, 2);
  assert.equal(planSession(afterDiagnostic(), plan, cfg, day(40)).newStage, 1);
  // A refresh that is not completed leaves the stage, and the next session is a refresh again.
  const cut = run(s, 25, ok(), { interrupted: true });
  assert.equal(cut.state.unit.stage, 4);
  assert.equal(planSession(cut.state, plan, cfg, day(26)).type, 'REFRESH');
});

test('spaced review: boxes by completed sessions, at most 3 items a session, out after box 4 (4.3)', () => {
  let s = afterDiagnostic();
  const errs = ['a', 'b', 'c', 'd'].map((x) => ({ original: x + ' are', corrected: x + ' is', structure: 's01' }));
  let r = run(s, 2, ok({}, { errors: errs }));
  s = r.state;
  assert.equal(s.review.length, 4);
  let sp = planSession(s, plan, cfg, day(3));
  assert.equal(sp.reviewItems.length, 3, 'at most 3');
  const id = sp.reviewItems[0].id;
  // Correct → box 2 → comes back after 3 completed sessions.
  r = run(s, 3, ok({}, { reviewResults: [{ id, correct: true }] }));
  s = r.state;
  assert.equal(s.review.find((x) => x.id === id).box, 2);
  const seenOn = [];
  for (let d = 4; d < 12; d++) {
    sp = planSession(s, plan, cfg, day(d));
    const here = sp.reviewItems.some((x) => x.id === id);
    if (here) seenOn.push(s.completed);
    s = run(s, d, ok({}, { reviewResults: sp.reviewItems.filter((x) => x.id !== id).map((x) => ({ id: x.id, correct: true })) })).state;
    if (here) break;
  }
  assert.equal(seenOn[0], r.state.completed + BOX_INTERVAL[2] - 1, 'box 2 comes back in the 3rd session after');
  // Wrong → back to box 1.
  const w = applyResult(s, plan, cfg, day(30), planSession(s, plan, cfg, day(30)), { durationSec: 9999 }, ok({}, { reviewResults: [{ id, correct: false }] }));
  assert.equal(w.state.review.find((x) => x.id === id).box, 1);
  // Correct in box 4 → out.
  const s4 = structuredClone(s);
  s4.review.find((x) => x.id === id).box = 4;
  const out = applyResult(s4, plan, cfg, day(31), planSession(s4, plan, cfg, day(31)), { durationSec: 9999 }, ok({}, { reviewResults: [{ id, correct: true }] }));
  assert.equal(out.state.review.find((x) => x.id === id), undefined);
});

test('the state is never changed in place', () => {
  const s = afterDiagnostic();
  const copy = JSON.stringify(s);
  planSession(s, plan, cfg, day(5));
  run(s, 5, ok({}, { errors: [{ original: 'x', corrected: 'y', structure: 's01' }] }));
  assert.equal(JSON.stringify(s), copy);
});

test('jumpTo (test row): to a structure and stage, once per value; "reset" starts again', async () => {
  const { jumpTo } = await import('../src/planner.js');
  const s0 = newState();
  const j = jumpTo(s0, plan, cfg, 's04 2');
  assert.deepEqual([j.unit.id, j.unit.stage, j.diag.done, j.jumpApplied], ['s04', 2, 2, 's04 2']);
  assert.equal(planSession(j, plan, cfg, day(1)).type, 'UNIT_STAGE');
  assert.equal(jumpTo(j, plan, cfg, 's04 2'), null, 'the same value again: nothing');
  assert.equal(jumpTo(j, plan, cfg, 's04 שלב 3').unit.stage, 3);
  assert.equal(jumpTo(j, plan, cfg, 's07').unit.stage, 1);
  // Written the way people write it.
  for (const v of ['s04-2', 'S04 2', 's04/2', 's4 2', 's04 שלב 2', 's04 stage 2']) {
    const x = jumpTo(s0, plan, cfg, v);
    assert.deepEqual([x && x.unit.id, x && x.unit.stage], ['s04', 2], v);
  }
  // After the unit, the plan goes on from there.
  let s = j;
  for (let i = 0; i < 3; i++) s = run(s, 2 + i, ok()).state;
  s = run(s, 6, ok({ s04: { needed: 10, correct: 9 } })).state;
  assert.equal(s.unit.id, 's05');
  const r = jumpTo(s, plan, cfg, 'reset');
  assert.equal(r.diag.done, 0);
  assert.equal(r.unit, null);
  for (const bad of ['', 's99 2', 'r1', 'hello', 's04 9']) assert.equal(jumpTo(s0, plan, cfg, bad), null, bad);
});
