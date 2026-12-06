// gemini.test.mjs — milestone 3, server side: choosing models, writing the passage (and falling
// back to the prepared one), the teacher's instructions, and the live token. Google is faked.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickModels, versionOf } from '../src/gemini.js';
import { checkPassage, marksRange } from '../src/writer.js';
import { buildInstructions, liveSetup, VOICES } from '../src/prompt.js';
import { DEFAULT_PLAN } from '../src/curriculum.js';
import { newState } from '../src/planner.js';
import { makeEnv, post, clock } from './harness.mjs';

const LIST = [
  { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
  { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
  { name: 'models/gemini-3.1-flash', supportedGenerationMethods: ['generateContent'] },
  { name: 'models/gemini-3.1-flash-image', supportedGenerationMethods: ['generateContent'] },
  { name: 'models/gemini-2.5-flash-native-audio-preview', supportedGenerationMethods: ['bidiGenerateContent'] },
  { name: 'models/gemini-3.1-flash-live-preview', supportedGenerationMethods: ['bidiGenerateContent'] },
  { name: 'models/gemini-3.1-flash-live', supportedGenerationMethods: ['bidiGenerateContent'] },
  { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }
];

/** A fake Google: models list, generateContent (by a function), auth_tokens. Records the calls. */
function fakeGoogle({ write = () => ({ title: 'T', text: 'x' }), tokenStatus = 200 } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: u, body, key: init.headers && init.headers['x-goog-api-key'] });
    if (u.includes('/models?')) return new Response(JSON.stringify({ models: LIST }));
    if (u.includes(':generateContent')) {
      const model = u.match(/models\/([^:]+):/)[1];
      const out = write(model, body.contents[0].parts[0].text);
      if (out instanceof Response) return out;
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }));
    }
    if (u.endsWith('/auth_tokens')) {
      if (tokenStatus !== 200) return new Response('{"error":"quota"}', { status: tokenStatus });
      return new Response(JSON.stringify({ name: 'auth_tokens/abc123' }));
    }
    return new Response('?', { status: 404 });
  };
  return calls;
}

const good = (n, name = 'Alin') => ({ title: 'At home', text: `${name} [[is]] at home. ` + 'The day [[is]] nice and calm. '.repeat(n - 1) + 'They walk to the park together and laugh a lot, then come back home for a warm dinner and talk about the whole day with the family.' });

test('the newest models are chosen: live for the conversation, lite then flash for writing', () => {
  const p = pickModels(LIST);
  assert.equal(p.live[0], 'gemini-3.1-flash-live');
  assert.equal(p.live[1], 'gemini-3.1-flash-live-preview');
  assert.deepEqual(p.text, ['gemini-3.1-flash-lite', 'gemini-3.1-flash', 'gemini-2.5-flash']);
  assert.deepEqual(versionOf('gemini-3.1-flash'), [3, 1]);
});

test('the passage check: marks by stage, length, no Hebrew, the learner is in it', () => {
  const user = { nameEn: 'Alin' };
  const s1 = { type: 'UNIT_STAGE', stage: 1, structure: 's01' };
  assert.deepEqual(marksRange(s1), [6, 10]);
  assert.deepEqual(marksRange({ type: 'UNIT_STAGE', stage: 5, structure: 's01' }), [1, 2]);
  assert.equal(checkPassage(good(6), s1, user), '');
  assert.match(checkPassage(good(3), s1, user), /marks 3/);
  assert.match(checkPassage({ title: 'x', text: 'Alin [[is]] here.' }, { type: 'UNIT_STAGE', stage: 5, structure: 's01' }, user), /words/);
  assert.match(checkPassage({ ...good(6), title: 'שלום' }, s1, user), /Hebrew/);
  assert.match(checkPassage(good(6, 'Maya'), s1, user), /learner/);
});

test('start: Gemini writes the passage; stage 1 keeps the marks, other stages do not', async () => {
  const calls = fakeGoogle({ write: () => good(6) });
  const env = makeEnv({ GEMINI_API_KEY: 'key-1' });
  const d = (await post(env, '/api/start', { code: 'alin-code-123' })).json.data;
  // Diagnostic: no structure, so the marks are removed.
  assert.equal(d.sessionType, 'DIAGNOSTIC');
  assert.doesNotMatch(d.passage.text, /\[\[/);
  assert.ok(calls.some((c) => c.url.includes('gemini-3.1-flash-lite:generateContent')));
  assert.ok(calls.every((c) => !c.key || c.key === 'key-1'), 'only the talk app\'s key');
});

test('start: a bad or missing answer from Gemini → the next model, then the prepared passage', async () => {
  let n = 0;
  fakeGoogle({ write: () => { n++; return { title: 'x', text: 'too short' }; } });
  const env = makeEnv({ GEMINI_API_KEY: 'k' });
  const d = (await post(env, '/api/start', { code: 'alin-code-123' })).json.data;
  assert.equal(n, 3, 'all three writing models tried');
  assert.match(d.passage.text, /^Alin has a busy week/);
  fakeGoogle({ write: () => new Response('busy', { status: 503 }) });
  const env2 = makeEnv({ GEMINI_API_KEY: 'k' });
  assert.match((await post(env2, '/api/start', { code: 'alin-code-123' })).json.data.passage.text, /^Alin has a busy week/);
});

test('start: a live token with the whole setup locked in it; the key never reaches the page', async () => {
  const calls = fakeGoogle({ write: () => good(6) });
  const env = makeEnv({ GEMINI_API_KEY: 'secret-key' });
  clock.now = () => Date.UTC(2027, 0, 1, 10);
  const r = await post(env, '/api/start', { code: 'alin-code-123' });
  clock.now = () => Date.now();
  const live = r.json.data.live;
  assert.equal(live.token, 'auth_tokens/abc123');
  assert.equal(live.model, 'gemini-3.1-flash-live');
  assert.match(live.url, /^wss:\/\/generativelanguage\.googleapis\.com\/ws\/google\.ai\.generativelanguage\.v1beta\.GenerativeService\.BidiGenerateContentConstrained$/);
  assert.doesNotMatch(JSON.stringify(r.json), /secret-key/);
  const tok = calls.find((c) => c.url.endsWith('/auth_tokens')).body;
  assert.equal(tok.uses, 1);
  assert.equal(new Date(tok.expireTime).getTime() - Date.UTC(2027, 0, 1, 10), 40 * 60000);
  const setup = tok.bidiGenerateContentSetup;
  assert.equal(setup.model, 'models/gemini-3.1-flash-live');
  assert.deepEqual(setup.generationConfig.responseModalities, ['AUDIO']);
  assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Sulafat');
  assert.match(setup.systemInstruction.parts[0].text, /You are Miss Bella/);
  assert.deepEqual(setup.tools[0].functionDeclarations.map((f) => f.name), ['show_picture', 'end_session']);
  assert.deepEqual(setup.inputAudioTranscription, {});
  // LIVE_MODEL and LIVE_API_VERSION override without a code change.
  fakeGoogle({ write: () => good(6) });
  const env2 = makeEnv({ GEMINI_API_KEY: 'k', LIVE_MODEL: 'gemini-9-live', LIVE_API_VERSION: 'v1alpha' });
  const l2 = (await post(env2, '/api/start', { code: 'alin-code-123' })).json.data.live;
  assert.equal(l2.model, 'gemini-9-live');
  assert.match(l2.url, /v1alpha/);
});

test('start: if the token fails, the session still starts and the page is told why', async () => {
  fakeGoogle({ write: () => good(6), tokenStatus: 429 });
  const d = (await post(makeEnv({ GEMINI_API_KEY: 'k' }), '/api/start', { code: 'alin-code-123' })).json.data;
  assert.equal(d.live.error, 'live_unavailable');
  assert.ok(d.passage.text);
});

test('a new token for a started session; none for an ended one or someone else\'s', async () => {
  fakeGoogle({ write: () => good(6) });
  const env = makeEnv({ GEMINI_API_KEY: 'k' });
  const st = (await post(env, '/api/start', { code: 'alin-code-123' })).json.data;
  assert.equal((await post(env, '/api/token', { code: 'alin-code-123', sessionId: st.sessionId })).json.data.live.token, 'auth_tokens/abc123');
  assert.equal((await post(env, '/api/token', { code: 'abba-code-456', sessionId: st.sessionId })).json.error.code, 'no_session');
  await post(env, '/api/end', { code: 'alin-code-123', sessionId: st.sessionId, activeSec: 60 });
  assert.equal((await post(env, '/api/token', { code: 'alin-code-123', sessionId: st.sessionId })).json.error.code, 'session_ended');
});

test('a reload continues the same session with the same passage, and gets a fresh token', async () => {
  let n = 0;
  fakeGoogle({ write: () => { n++; return good(6); } });
  const env = makeEnv({ GEMINI_API_KEY: 'k' });
  const a = (await post(env, '/api/start', { code: 'alin-code-123' })).json.data;
  const b = (await post(env, '/api/start', { code: 'alin-code-123' })).json.data;
  assert.equal(a.sessionId, b.sessionId);
  assert.equal(a.passage.text, b.passage.text);
  assert.equal(n, 1, 'written once');
  assert.ok(b.live.token);
});

test('the voice sample: a short token with the chosen voice', async () => {
  const calls = fakeGoogle();
  const env = makeEnv({ GEMINI_API_KEY: 'k' });
  const r = await post(env, '/api/voice', { code: 'alin-code-123', voice: 'Aoede' });
  assert.equal(r.json.data.live.token, 'auth_tokens/abc123');
  const setup = calls.find((c) => c.url.endsWith('/auth_tokens')).body.bidiGenerateContentSetup;
  assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Aoede');
  assert.match(setup.systemInstruction.parts[0].text, /Hi Alin! I am/);
  assert.ok(VOICES.length >= 4);
});

test('the end counts active time, not clock time (spec 4.5)', async () => {
  fakeGoogle({ write: () => good(6) });
  const env = makeEnv({ GEMINI_API_KEY: 'k', TEST_ANALYSIS: '1' });
  const st = (await post(env, '/api/start', { code: 'alin-code-123' })).json.data;
  // 20 minutes on the clock, but only 5 of them active: below the 8-minute minimum.
  const r = await post(env, '/api/end', { code: 'alin-code-123', sessionId: st.sessionId, durationSec: 1200, activeSec: 300, silenceSec: 900, turns: 4, analysis: { goalMet: true } });
  assert.deepEqual([r.json.data.completed, r.json.data.event], [false, 'not_completed']);
});

/* ---------- the teacher's instructions ---------- */

const user = { name: 'אלין', nameEn: 'Alin', gender: 'f', description: 'a 10-year-old girl in Israel, 5th grade', level: 'A1-A2', about: 'Has a cat called Mitzi and two brothers.' };
const sp = (o) => ({ type: 'UNIT_STAGE', stage: 1, structure: 's01', reviewIds: [], reviewItems: [], minMinutes: 8, maxMinutes: 25, warmup: false, ...o });

test('instructions: base + stage block + today, with the learner\'s details and nothing left unfilled', () => {
  const st = newState();
  st.structures.s04 = { status: 'mastered' };
  const t = buildInstructions(sp({}), DEFAULT_PLAN, user, st, 'Alin [[is]] at home.');
  assert.match(t, /^You are Miss Bella, an English teacher who talks by voice with Alin\n\(a 10-year-old girl in Israel, 5th grade, level A1-A2\)/);
  // A person with a life (third test, 6 Dec): she shares, not only asks.
  assert.match(t, /WHO YOU ARE\nYou live in a small house with a garden and a lazy old dog called Biscuit/);
  assert.match(t, /At most every second turn ends with a question/);
  assert.match(t, /EXAMPLES OF YOUR TURNS/);
  assert.match(t, /BAD: {2}"Great job! What else do you like to do\?"/);
  assert.match(t, /Stay on a topic she cares about for several turns/);
  assert.match(t, /No praise words after answers/);
  assert.match(t, /Never flatter or judge the person/);
  assert.match(t, /Never go through a list of questions/);
  assert.match(t, /Words for level A1-A2: only common, everyday words that a beginner knows/);
  // The background, quietly.
  assert.match(t, /BACKGROUND ABOUT Alin \(from the parent, for you only\): Has a cat called Mitzi/);
  assert.match(t, /Never quote it or say you read or heard it/);
  assert.match(t, /Never leave a topic that is going well/);
  assert.match(t, /If Alin corrects you, accept it/);
  // A child: encouragement about effort, and privacy rules.
  assert.match(t, /ENCOURAGEMENT \(a child\)/);
  assert.match(t, /PRIVACY AND SAFETY \(a child\)/);
  assert.match(t, /suggest talking to a parent or a\n  trusted adult/);
  // Stage, structures, mistakes.
  assert.match(t, /STAGE 1 - DISCOVERY/);
  assert.match(t, /Do NOT state the rule yourself/);
  assert.match(t, /Current structure \(to be \(present\) \(am \/ is \/ are\)\)/);
  assert.match(t, /Mastered structures \(present simple \(he plays\)\)/);
  assert.match(t, /Structures not yet taught: ignore errors/);
  // Silence: the page tells her.
  assert.match(t, /SILENCE - you cannot hear silence; the page tells you:\n- \[SILENCE 1\]/);
  assert.match(t, /\[MIN_TIME_REACHED\]/);
  assert.match(t, /Alin \[\[is\]\] at home/);
  assert.doesNotMatch(t, /\{[a-z_]+\}/, 'no placeholder left');
  assert.doesNotMatch(t, /[\u0590-\u05FF]/, 'no Hebrew in the instructions');
  assert.ok(t.length < 7000, 'short enough: ' + t.length);
});

test('correction "all": every mistake recast gently, except in the check (stage 5)', () => {
  const dad = { ...user, nameEn: 'Dad', gender: 'm', age: 44, correction: 'כל שגיאה בעדינות' };
  assert.match(buildInstructions(sp({ stage: 2 }), DEFAULT_PLAN, dad, newState(), ''), /Any other mistake: recast it gently/);
  assert.match(buildInstructions(sp({ type: 'DIAGNOSTIC', structure: null }), DEFAULT_PLAN, dad, newState(), ''), /Any other mistake: recast it gently/);
  assert.match(buildInstructions(sp({ stage: 5 }), DEFAULT_PLAN, dad, newState(), ''), /Structures not yet taught: ignore errors/);
  assert.match(buildInstructions(sp({ stage: 2 }), DEFAULT_PLAN, { ...dad, correction: 'לפי השלב' }, newState(), ''), /Structures not yet taught: ignore errors/);
  assert.match(buildInstructions(sp({ stage: 2 }), DEFAULT_PLAN, { ...dad, correction: '' }, newState(), ''), /Structures not yet taught: ignore errors/);
  // Any other value written by hand ("בדיקה עדינה") means: correct.
  assert.match(buildInstructions(sp({ stage: 2 }), DEFAULT_PLAN, { ...dad, correction: 'בדיקה עדינה' }, newState(), ''), /Any other mistake: recast it gently/);
});

test('instructions: each stage and session type has its block; male pronouns for a male learner', () => {
  const blocks = { 2: 'STAGE 2 - RULE', 3: 'STAGE 3 - COMMUNICATIVE TASK A', 4: 'STAGE 4 - COMMUNICATIVE TASK B', 5: 'STAGE 5 - CHECK' };
  for (const [stage, title] of Object.entries(blocks)) assert.match(buildInstructions(sp({ stage: Number(stage) }), DEFAULT_PLAN, user, newState(), ''), new RegExp(title));
  assert.match(buildInstructions(sp({ stage: 3 }), DEFAULT_PLAN, user, newState(), ''), /Task: Describe your room/);
  assert.match(buildInstructions(sp({ stage: 4 }), DEFAULT_PLAN, user, newState(), ''), /Task: Guess game/);
  assert.match(buildInstructions(sp({ type: 'DIAGNOSTIC', structure: null }), DEFAULT_PLAN, user, newState(), ''), /DIAGNOSTIC/);
  assert.match(buildInstructions(sp({ type: 'REVIEW', structure: null, reviewIds: ['s01', 's02'] }), DEFAULT_PLAN, user, newState(), ''), /chances to use each of: to be \(present\) \(am \/ is \/ are\); there is/);
  assert.match(buildInstructions(sp({ type: 'REFRESH', stage: 4 }), DEFAULT_PLAN, user, newState(), ''), /REFRESH/);
  assert.match(buildInstructions(sp({ warmup: true }), DEFAULT_PLAN, user, newState(), ''), /WARM-UP/);
  const review = buildInstructions(sp({ reviewItems: [{ corrected: 'She is happy', original: 'She are happy' }] }), DEFAULT_PLAN, user, newState(), '');
  assert.match(review, /- "She is happy" \(was: "She are happy"\)/);
  const dad = buildInstructions(sp({ stage: 2 }), DEFAULT_PLAN, { ...user, nameEn: 'Dad', gender: 'm', description: 'an adult learner', about: '' }, newState(), '');
  assert.match(dad, /prompt him to fix it/);
  assert.match(dad, /ENCOURAGEMENT \(an adult\)\n- Almost no praise\. Talk to him as an equal\./);
  assert.match(dad, /PRIVACY\n- Do not probe private matters; follow what he chooses/);
  assert.doesNotMatch(dad, /\{[a-z_]+\}/);
  assert.match(dad, /Use his own life/);
  assert.match(dad, /\{?Dad\}?: "I played football today\."/);
  assert.doesNotMatch(dad, /\bher\b|\bshe\b/);
  assert.match(buildInstructions(sp({}), DEFAULT_PLAN, { ...user, teacherName: 'Miss Luna' }, newState(), ''), /^You are Miss Luna/);
});

test('age group: from the age row, else from the description', async () => {
  const { ageGroup } = await import('../src/prompt.js');
  assert.equal(ageGroup({ age: 10 }), 'child');
  assert.equal(ageGroup({ age: '15' }), 'teen');
  assert.equal(ageGroup({ age: 44 }), 'adult');
  assert.equal(ageGroup({ age: '', description: 'an adult learner' }), 'adult');
  assert.equal(ageGroup({ description: 'a 10-year-old girl' }), 'child');
  assert.equal(ageGroup({}), 'child', 'unknown: the careful choice');
});

test('words by level: simple for A1-A2, natural for B2 and up', async () => {
  const { levelWords } = await import('../src/prompt.js');
  assert.match(levelWords('A1-A2'), /only common, everyday words/);
  assert.match(levelWords('A2'), /only common/);
  assert.match(levelWords('A2-B1'), /explain any less common word/);
  assert.match(levelWords('B1'), /explain/);
  assert.match(levelWords('B2'), /natural/);
  assert.match(levelWords('C1'), /natural/);
});

test('the live setup: audio answers, voice, instructions, tools, both transcriptions, resumption', () => {
  const s = liveSetup('gemini-x-live', 'INSTR', 'Aoede');
  assert.deepEqual(Object.keys(s).sort(), ['generationConfig', 'inputAudioTranscription', 'model', 'outputAudioTranscription', 'sessionResumption', 'systemInstruction', 'tools']);
  assert.equal(s.systemInstruction.parts[0].text, 'INSTR');
});
