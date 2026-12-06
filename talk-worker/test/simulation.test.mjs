// simulation.test.mjs — spec ch. 14, "a test without Alin": 15 sessions with made-up analyses,
// including an interrupted session, a 10-day break and a check at 65%. Everything runs for real
// (server code, a real SQLite as D1, the sheet's script on an in-memory sheet); only the analysis
// is made up (TEST_ANALYSIS=1, which is never set on the real server).
// After every session: the state in the database and the rows in the sheet are checked.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeGas, bridgeFetch } from './gas.mjs';
import { makeEnv, post, worker, clock } from './harness.mjs';
import { getLearner } from '../src/store.js';

const DAY0 = Date.UTC(2027, 0, 1, 10); // 12:00 in Israel
const at = (d, extraMin = 0) => DAY0 + d * 86400000 + extraMin * 60000;

function setup() {
  const gas = makeGas();
  gas.ctx.setup();
  const net = { calls: 0, down: false };
  globalThis.fetch = bridgeFetch(gas, net);
  const env = makeEnv({ BRIDGE_URL: 'https://script.google.test/exec', BRIDGE_SECRET: gas.props.get('BRIDGE_SECRET'), TALK_CODES: '', TEST_ANALYSIS: '1' });
  const s = gas.sheet('הגדרות').getDataRange().getValues();
  const codes = s.find((r) => r[0] === 'code');
  return { gas, env, net, alin: codes[2], abba: codes[3] };
}

const ok = (structures = {}, extra = {}) => ({ goalMet: true, structures, errors: [], reviewResults: [], ...extra });

test('15 sessions: the state in the database and the sheet follow the rules at every step', async () => {
  const { gas, env, net, alin, abba } = setup();
  const state = async () => (await getLearner(env.DB, alin)).state;
  const sheetState = () => gas.sheet('מצב').rows().find((r) => r[0] === 'אלין');
  const structRow = (id) => gas.sheet('מבנים').rows().find((r) => r[0] === 'אלין' && r[1] === id);
  let n = 0;

  /** One session: start on day d, end after `min` minutes with this analysis. */
  async function session(d, analysis, { min = 30, interrupted = false, expect } = {}) {
    clock.now = () => at(d);
    const st = await post(env, '/api/start', { code: alin });
    assert.equal(st.json.ok, true, JSON.stringify(st.json.error));
    const plan = st.json.data;
    if (expect) for (const [k, v] of Object.entries(expect)) assert.deepEqual(plan[k], v, `session ${n + 1}: ${k}`);
    clock.now = () => at(d, min);
    const end = await post(env, '/api/end', { code: alin, sessionId: plan.sessionId, durationSec: min * 60, interrupted, analysis });
    assert.equal(end.json.ok, true, JSON.stringify(end.json.error));
    n++;
    assert.equal(gas.sheet('יומן סשנים').rows().length, n, 'one log row per session');
    return { plan, result: end.json.data };
  }

  // 1–2: diagnostic. s01 at 16/16 → mastered in advance; s04 at 7/10 is not.
  let r = await session(1, ok({ s01: { needed: 10, correct: 10 }, s04: { needed: 5, correct: 3 } }), { expect: { sessionType: 'DIAGNOSTIC' } });
  assert.match(r.plan.passage.text, /^Alin has a busy week/);
  assert.deepEqual(sheetState().slice(1, 3), ['אבחון', '2/2']);
  r = await session(2, ok({ s01: { needed: 6, correct: 6 }, s04: { needed: 5, correct: 4 } }), { expect: { sessionType: 'DIAGNOSTIC' } });
  assert.equal((await state()).structures.s01.premastered, true);
  assert.equal(structRow('s01')[3], 'נשלט (מהאבחון)');
  assert.equal(structRow('s04')[3], 'טרם התחיל');
  assert.deepEqual(sheetState().slice(1, 3), ['s02 there is / has got', '1']);

  // 3: s02 stage 1, the passage is highlighted.
  r = await session(3, ok(), { expect: { sessionType: 'UNIT_STAGE', stage: 1 } });
  assert.equal(r.plan.passage.highlighted, true);
  assert.match(r.plan.passage.text, /\[\[There is\]\]/);
  assert.equal(r.result.event, 'stage_up');

  // 4: a second session the same day: free practice; its mistake is kept for review.
  r = await session(3, ok({}, { errors: [{ original: 'There is two cats', corrected: 'There are two cats', structure: 's02', selfCorrected: false }] }),
    { expect: { stage: 2 } });
  assert.deepEqual([r.result.completed, r.result.advanced, r.result.event], [true, false, 'free_practice']);
  assert.equal((await state()).unit.stage, 2);
  assert.equal(gas.sheet('יומן טעויות').rows().length, 1);
  assert.equal(gas.sheet('חזרה במרווחים').rows().find((x) => x[0] === 'אלין')[4], 1);

  // 5: interrupted by a technical problem: nothing moves.
  r = await session(4, ok(), { interrupted: true, expect: { stage: 2 } });
  assert.deepEqual([r.result.completed, r.result.event], [false, 'not_completed']);
  assert.equal((await state()).unit.stage, 2);
  assert.equal(gas.sheet('יומן סשנים').rows()[4][13], 'נקטע');

  // 6: stage 2 again; the review item comes up and is used correctly → box 2.
  clock.now = () => at(5);
  const again = (await post(env, '/api/start', { code: alin })).json.data;
  assert.equal(again.reviewItems.length, 1);
  assert.equal(again.reviewItems[0].corrected, 'There are two cats');
  clock.now = () => at(5, 30);
  const e6 = await post(env, '/api/end', { code: alin, sessionId: again.sessionId, durationSec: 30 * 60, analysis: ok({}, { reviewResults: [{ id: again.reviewItems[0].id, correct: true }] }) });
  n++;
  assert.equal(e6.json.data.event, 'stage_up');
  assert.equal(gas.sheet('חזרה במרווחים').rows().find((x) => x[0] === 'אלין')[4], 2);

  // 7–8: stages 3 and 4.
  await session(6, ok(), { expect: { stage: 3 } });
  await session(7, ok(), { expect: { stage: 4 } });

  // 9: the check at 65% → reinforcement loop, back to stage 3.
  r = await session(8, ok({ s02: { needed: 20, correct: 13 } }), { expect: { stage: 5 } });
  assert.equal(r.result.event, 'loop');
  assert.equal(structRow('s02')[4], 65);
  assert.equal(structRow('s02')[7], 1);
  assert.deepEqual(sheetState().slice(2, 4), ['3', 1]);

  // 10: after a 10-day break: a warm-up, and the stage stays (below 21 days).
  r = await session(18, ok(), { expect: { sessionType: 'UNIT_STAGE', stage: 3, warmup: true } });
  assert.equal(gas.sheet('יומן סשנים').rows().at(-1)[11], 'כן');

  // 11–12: stage 4, then the check at 85% → mastered, next structure s03.
  await session(19, ok(), { expect: { stage: 4, warmup: false } });
  r = await session(20, ok({ s02: { needed: 20, correct: 17 } }), { expect: { stage: 5 } });
  assert.equal(r.result.event, 'mastered');
  assert.equal(structRow('s02')[3], 'נשלט');
  assert.equal(structRow('s02')[6], '2027-01-21');

  // 13: too short (2 minutes) → not completed. (After 10 completed sessions the minimum is 9 minutes, 4.4.)
  r = await session(21, ok(), { min: 2, expect: { sessionType: 'UNIT_STAGE', stage: 1, minMinutes: 9 } });
  assert.equal(r.result.completed, false);

  // 14–15: s03 stages 1 and 2, with mistakes logged.
  await session(22, ok(), { expect: { stage: 1 } });
  await session(23, ok({}, { errors: [{ original: 'a apple', corrected: 'an apple', structure: 's03', selfCorrected: true }] }), { expect: { stage: 2 } });

  assert.equal(n, 15);
  const s = await state();
  assert.deepEqual([s.unit.id, s.unit.stage, s.completed, s.lastCompletedDate], ['s03', 3, 12, '2027-01-24']);
  assert.equal(gas.sheet('יומן סשנים').rows().length, 15);
  assert.equal(gas.sheet('יומן טעויות').rows().length, 2);
  assert.equal(gas.sheet('יומן טעויות').rows()[1][5], 'כן');
  assert.deepEqual(sheetState().slice(1, 6), ['s03 articles and plurals', '3', 0, 12, '2027-01-24']);
  // Dad's progress is untouched.
  assert.equal(await getLearner(env.DB, abba), null);
  assert.equal(gas.sheet('מצב').rows().filter((x) => x[0] === 'אבא').length, 0);
  assert.ok(net.calls > 0);
  // The default plan was written to the sheet the first time.
  assert.equal(gas.sheet('תוכנית').rows().length, 24);
  clock.now = () => Date.now();
});

test('the sheet down: the session still ends, rows wait and are sent later by the 5-minute job', async () => {
  const { gas, env, net, alin } = setup();
  clock.now = () => at(1);
  const st = (await post(env, '/api/start', { code: alin })).json.data;
  net.down = true;
  const end = await post(env, '/api/end', { code: alin, sessionId: st.sessionId, durationSec: 1800, analysis: ok() });
  assert.equal(end.json.ok, true);
  assert.equal(gas.sheet('יומן סשנים').rows().length, 0);
  net.down = false;
  clock.now = () => at(1, 10);
  await worker.scheduled({}, env);
  assert.equal(gas.sheet('יומן סשנים').rows().length, 1);
  assert.equal(gas.sheet('מצב').rows()[0][0], 'אלין');
  clock.now = () => Date.now();
});

test('a change in the settings tab is used by the next session after 2 minutes; the last known settings stay if the sheet is down', async () => {
  const { gas, env, net, alin } = setup();
  clock.now = () => at(1);
  assert.equal((await post(env, '/api/start', { code: alin })).json.data.minMinutes, 8);
  const st = gas.sheet('הגדרות');
  const row = st.getDataRange().getValues().findIndex((r) => r[0] === 'baseMinutes');
  st.getRange(row + 1, 3).setValue(12);
  const end = async () => { /* a new session each time: end the open one */
    const sid = (await env.DB.prepare("SELECT id FROM sessions WHERE status = 'started'").first() || {}).id;
    if (sid) await post(env, '/api/end', { code: alin, sessionId: sid, activeSec: 1 });
  };
  await end();
  clock.now = () => at(1, 1);
  assert.equal((await post(env, '/api/start', { code: alin })).json.data.minMinutes, 8, 'kept for 2 minutes');
  await end();
  clock.now = () => at(1, 3);
  assert.equal((await post(env, '/api/start', { code: alin })).json.data.minMinutes, 12, 'the very next session after that');
  // The sheet cannot be reached: the last known settings and users still work.
  await end();
  net.down = true;
  clock.now = () => at(2);
  assert.equal((await post(env, '/api/start', { code: alin })).json.ok, true);
  // A user made inactive in the sheet is refused at once (after the 2 minutes).
  net.down = false;
  const activeRow = st.getDataRange().getValues().findIndex((r) => r[0] === 'active');
  st.getRange(activeRow + 1, 3).setValue('לא');
  clock.now = () => at(3);
  assert.equal((await post(env, '/api/start', { code: alin })).json.error.code, 'inactive');
  clock.now = () => Date.now();
});

test('two ends of the same session at once count once', async () => {
  const { env, alin } = setup();
  clock.now = () => at(1);
  const st = (await post(env, '/api/start', { code: alin })).json.data;
  const body = { code: alin, sessionId: st.sessionId, durationSec: 1800, analysis: ok() };
  const [a, b] = await Promise.all([post(env, '/api/end', body), post(env, '/api/end', body)]);
  const oks = [a, b].filter((x) => x.json.ok);
  assert.ok(oks.length >= 1);
  assert.equal((await getLearner(env.DB, alin)).state.diag.done, 1);
  clock.now = () => Date.now();
});

test('without TEST_ANALYSIS, an analysis sent by the page is ignored', async () => {
  const { env, alin } = setup();
  env.TEST_ANALYSIS = '';
  clock.now = () => at(1);
  const st = (await post(env, '/api/start', { code: alin })).json.data;
  const r = await post(env, '/api/end', { code: alin, sessionId: st.sessionId, durationSec: 1800, analysis: ok() });
  assert.deepEqual([r.json.data.analysed, r.json.data.completed], [false, false]);
  clock.now = () => Date.now();
});

test('a row the sheet fails to write is kept with its error and tried again, not lost', async () => {
  const { gas, env, alin } = setup();
  clock.now = () => at(1);
  await post(env, '/api/start', { code: alin }); // queues the plan for the sheet
  const real = gas.ctx.seedPlan;
  gas.ctx.seedPlan = () => { throw new Error('sheet is protected'); };
  await worker.scheduled({}, env);
  const row = await env.DB.prepare('SELECT tries, last_error FROM reports').first();
  assert.deepEqual([row.tries, row.last_error], [1, 'sheet is protected']);
  assert.equal(gas.sheet('תוכנית').rows().length, 0);
  gas.ctx.seedPlan = real;
  clock.now = () => at(1, 5);
  await worker.scheduled({}, env);
  assert.equal(gas.sheet('תוכנית').rows().length, 24);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM reports').first()).n, 0);
  clock.now = () => Date.now();
});

test('starting a session sends waiting rows right away (in the background)', async () => {
  const { gas, env, alin } = setup();
  clock.now = () => at(1);
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const res = await worker.fetch(new Request('https://aline-talk.test/api/start', {
    method: 'POST', headers: { Origin: 'https://michael-shalamaev.github.io' }, body: JSON.stringify({ code: alin })
  }), env, ctx);
  assert.equal((await res.json()).ok, true);
  await Promise.all(waits);
  assert.equal(gas.sheet('תוכנית').rows().length, 24);
  clock.now = () => Date.now();
});

test('the voices page saves the voice and the teacher\'s name into the user\'s column; the next token uses them', async () => {
  const { gas, env, alin } = setup();
  env.GEMINI_API_KEY = 'k';
  const real = globalThis.fetch;
  const sheetFetch = real;
  const tokens = [];
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('/models?')) return new Response(JSON.stringify({ models: [{ name: 'models/gemini-x-live', supportedGenerationMethods: ['bidiGenerateContent'] }] }));
    if (u.includes(':generateContent')) return new Response('no', { status: 503 });
    if (u.endsWith('/auth_tokens')) { tokens.push(JSON.parse(init.body)); return new Response(JSON.stringify({ name: 'auth_tokens/x' })); }
    return sheetFetch(url, init);
  };
  try {
    clock.now = () => at(1);
    const g = (await post(env, '/api/prefs', { code: alin, get: true })).json.data;
    assert.deepEqual([g.voice, g.teacherName], ['Sulafat', 'Miss Bella']);
    assert.equal((await post(env, '/api/prefs', { code: alin, voice: 'Nope' })).json.error.code, 'bad_voice');
    assert.equal((await post(env, '/api/prefs', { code: alin, teacherName: 'מורה' })).json.error.code, 'bad_name');
    assert.equal((await post(env, '/api/prefs', { code: alin, voice: 'Leda', teacherName: '  Miss   Luna ' })).json.ok, true);
    const s = gas.sheet('הגדרות').getDataRange().getValues();
    assert.deepEqual(s.find((r) => r[0] === 'voice').slice(2), ['Leda', 'Sulafat'], 'only her column');
    assert.deepEqual(s.find((r) => r[0] === 'teacherName').slice(2), ['Miss Luna', 'Miss Bella']);
    // The settings are read again, and the next session's token has the new voice and name.
    const st = (await post(env, '/api/start', { code: alin })).json.data;
    assert.ok(st.live.token);
    const setup = tokens.at(-1).bidiGenerateContentSetup;
    assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Leda');
    assert.match(setup.systemInstruction.parts[0].text, /^You are Miss Luna/);
  } finally {
    globalThis.fetch = real;
    clock.now = () => Date.now();
  }
});

test('transcripts: kept only when the user\'s setting is on, readable by the link\'s key, deleted after the days', async () => {
  const { gas, env, alin, abba } = setup();
  const st = gas.sheet('הגדרות');
  const keepRow = st.getDataRange().getValues().findIndex((r) => r[0] === 'keepTranscript');
  assert.ok(keepRow > 0, 'the setting row exists');
  assert.equal(st.getDataRange().getValues()[keepRow][2], 'לא', 'off by default');
  st.getRange(keepRow + 1, 4).setValue('כן'); // on for Dad only
  clock.now = () => at(1);
  const talk = 'T: Hi Dad! How was your day?\nS: I went to the sea.\nT: The sea! Did you swim?';
  for (const code of [alin, abba]) {
    const sid = (await post(env, '/api/start', { code })).json.data.sessionId;
    await post(env, '/api/end', { code, sessionId: sid, activeSec: 600, transcript: talk });
  }
  const rows = await env.DB.prepare('SELECT user, text FROM transcripts').all();
  assert.deepEqual(rows.results.map((r) => r.user), [abba], 'only Dad\'s');
  const log = gas.sheet('יומן סשנים').rows();
  assert.equal(log.find((r) => r[1] === 'אלין')[17], '');
  const link = log.find((r) => r[1] === 'אבא')[17];
  assert.match(link, /^https:\/\/michael-shalamaev\.github\.io\/Aline-Reading\/talk\/transcript\.html\?s=\w+&t=[0-9a-f]{32}$/);
  const q = new URL(link).searchParams;
  const r = await post(env, '/api/transcript', { s: q.get('s'), t: q.get('t') });
  assert.equal(r.json.data.text, talk);
  assert.equal(r.json.data.date, '2027-01-02');
  // A wrong key, or someone else's session: nothing.
  assert.equal((await post(env, '/api/transcript', { s: q.get('s'), t: 'x'.repeat(32) })).json.error.code, 'not_found');
  // After 30 days it is deleted by the 5-minute job.
  clock.now = () => at(32);
  await worker.scheduled({}, env);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM transcripts').first()).n, 0);
  assert.equal((await post(env, '/api/transcript', { s: q.get('s'), t: q.get('t') })).json.error.code, 'not_found');
  clock.now = () => Date.now();
});

test('the jumpTo row in the sheet moves the user; the next sessions go on from there', async () => {
  const { gas, env, alin } = setup();
  const st = gas.sheet('הגדרות');
  const row = st.getDataRange().getValues().findIndex((r) => r[0] === 'jumpTo');
  assert.ok(row > 0);
  st.getRange(row + 1, 3).setValue('s05 3');
  clock.now = () => at(1);
  let d = (await post(env, '/api/start', { code: alin })).json.data;
  assert.deepEqual([d.sessionType, d.structure.id, d.stage], ['UNIT_STAGE', 's05', 3]);
  await post(env, '/api/end', { code: alin, sessionId: d.sessionId, activeSec: 1200, analysis: ok() });
  clock.now = () => at(2);
  d = (await post(env, '/api/start', { code: alin })).json.data;
  assert.deepEqual([d.structure.id, d.stage], ['s05', 4], 'not moved back by the same value');
  clock.now = () => Date.now();
});
