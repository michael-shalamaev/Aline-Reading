// timing.test.mjs — active time and silence (spec 4.5), the page's talk/js/timing.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TalkClock } from '../../talk/js/timing.js';

/** Runs the clock for `sec` seconds in 100 ms steps with this speaking state. */
function run(c, t, sec, speaking = {}) {
  let ev = '';
  for (let i = 0; i < sec * 10; i++) {
    t.now += 100;
    const e = c.tick(t.now, speaking);
    if (e) ev = ev || e;
  }
  return ev;
}

test('talking counts as active time; a short silence too', () => {
  const t = { now: 0 };
  const c = new TalkClock({}, 0);
  run(c, t, 30, { user: true });
  run(c, t, 10, { teacher: true });
  run(c, t, 15); // waiting for an answer, under 20 s
  assert.deepEqual(c.summary(t.now), { activeSec: 55, silenceSec: 0, durationSec: 55, turns: 1 });
});

test('after 20 s of waiting the clock stops; the teacher asking again does not restart the waiting', () => {
  const t = { now: 0 };
  const c = new TalkClock({}, 0);
  run(c, t, 10);                 // 10 s waiting (active)
  run(c, t, 3, { teacher: true }); // the teacher asks again (active)
  run(c, t, 25);                 // 10 more s active, then 15 s silence
  const s = c.summary(t.now);
  assert.equal(s.activeSec, 10 + 3 + 10);
  assert.equal(s.silenceSec, 15);
  assert.equal(c.stopped, true);
  run(c, t, 2, { user: true });  // she answers: waiting starts again
  assert.equal(c.stopped, false);
  assert.equal(c.summary(t.now).turns, 1);
});

test('60 s of waiting pauses; nothing counts while paused; 5 minutes paused closes', () => {
  const t = { now: 0 };
  const c = new TalkClock({}, 0);
  assert.equal(run(c, t, 61), 'pause');
  const at = c.summary(t.now);
  assert.deepEqual([at.activeSec, at.silenceSec], [20, 40]);
  assert.equal(run(c, t, 120), '');
  assert.deepEqual([c.summary(t.now).activeSec, c.summary(t.now).silenceSec], [20, 40]);
  assert.equal(run(c, t, 181), 'close');
});

test('resume after a pause starts the waiting again', () => {
  const t = { now: 0 };
  const c = new TalkClock({ stopSec: 5, pauseSec: 10, closeMin: 1 }, 0);
  assert.equal(run(c, t, 11), 'pause');
  c.resume(t.now);
  assert.equal(c.paused, false);
  assert.equal(run(c, t, 4), '');
  run(c, t, 3, { user: true });
  assert.equal(c.summary(t.now).turns, 1);
});

test('each new stretch of the learner\'s speech is one answer', () => {
  const t = { now: 0 };
  const c = new TalkClock({}, 0);
  for (let i = 0; i < 4; i++) { run(c, t, 2, { user: true }); run(c, t, 2, { teacher: true }); }
  assert.equal(c.summary(t.now).turns, 4);
});
