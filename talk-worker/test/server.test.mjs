// server.test.mjs — the talk server, milestone 1: who may call it, and what it answers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { makeEnv, post, get, worker, clock, ORIGIN } from './harness.mjs';

const story = { title: 'Pip and the Ball', text: 'Maya has a dog.\n\nThe dog is happy.', child: 'אלין', ts: 1764800000000 };

test('a plain visit shows the version, nothing else', async () => {
  const r = await get(makeEnv(), '/');
  assert.equal(r.status, 200);
  assert.equal(r.json.name, 'aline-talk');
  assert.match(r.json.v, /^\d+\.\d+\.\d+$/);
});

test('start with a valid code returns the user and a passage, and no token yet', async () => {
  const r = await post(makeEnv(), '/api/start', { code: 'alin-code-123', story, storySource: 'reading' });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  const d = r.json.data;
  assert.equal(d.user.name, 'אלין');
  assert.equal(d.user.code, undefined, 'the code never goes back to the page');
  assert.equal(d.story.title, 'Pip and the Ball');
  assert.equal(d.story.source, 'reading');
  assert.equal(d.otherChild, '');
  assert.ok(d.passage.text.split(/\s+/).length >= 60);
  assert.equal(d.token, null);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

test('no code, a wrong code or an inactive user: no session (and so no token)', async () => {
  const env = makeEnv();
  for (const code of [undefined, '', 'nope', ' alin-code-12']) {
    const r = await post(env, '/api/start', { code, story });
    assert.equal(r.status, 401, String(code));
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error.code, 'unauthorized');
    assert.equal(r.json.data, undefined);
  }
  const off = await post(env, '/api/start', { code: 'off-code-789', story });
  assert.equal(off.status, 403);
  assert.equal(off.json.error.code, 'inactive');
});

test('each user is recognised by their own code', async () => {
  const env = makeEnv();
  const a = await post(env, '/api/start', { code: 'alin-code-123', story });
  const b = await post(env, '/api/start', { code: 'abba-code-456', story: { ...story, child: 'אבא' } });
  assert.equal(a.json.data.user.name, 'אלין');
  assert.equal(b.json.data.user.name, 'אבא');
  assert.equal(b.json.data.otherChild, '');
});

test('the code decides when the handed-over name is someone else', async () => {
  const r = await post(makeEnv(), '/api/start', { code: 'abba-code-456', story });
  assert.equal(r.json.data.user.name, 'אבא');
  assert.equal(r.json.data.otherChild, 'אלין');
});

test('without a story (opened directly), start still works', async () => {
  const r = await post(makeEnv(), '/api/start', { code: 'alin-code-123' });
  assert.equal(r.json.ok, true);
  assert.equal(r.json.data.story, null);
});

test('only the page\'s origin may call; others are refused before anything else', async () => {
  const env = makeEnv();
  for (const origin of ['https://evil.example', '', 'https://michael-shalamaev.github.io.evil.example']) {
    const r = await post(env, '/api/start', { code: 'alin-code-123', story }, { origin });
    assert.equal(r.status, 403, origin || '(none)');
    assert.equal(r.json.error.code, 'origin');
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), null);
  }
});

test('ALLOWED_ORIGIN may list more than one origin', async () => {
  const env = makeEnv({ ALLOWED_ORIGIN: ORIGIN + ', http://localhost:8080' });
  const r = await post(env, '/api/start', { code: 'alin-code-123' }, { origin: 'http://localhost:8080' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), 'http://localhost:8080');
});

test('guessing codes from one address is limited', async () => {
  const env = makeEnv({ RATE_LIMIT_PER_MINUTE: '5' });
  clock.now = () => 1764800000000;
  try {
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await post(env, '/api/start', { code: 'guess' + i }, { ip: '9.9.9.9' })).json.error.code);
    assert.deepEqual(codes, ['unauthorized', 'unauthorized', 'unauthorized', 'unauthorized', 'unauthorized', 'rate_limited', 'rate_limited']);
    // Another address is not affected; the next minute starts again.
    assert.equal((await post(env, '/api/start', { code: 'alin-code-123' }, { ip: '8.8.8.8' })).json.ok, true);
    clock.now = () => 1764800000000 + 61000;
    assert.equal((await post(env, '/api/start', { code: 'alin-code-123' }, { ip: '9.9.9.9' })).json.ok, true);
  } finally {
    clock.now = () => Date.now();
  }
});

test('one user\'s requests are limited too, across addresses', async () => {
  const env = makeEnv({ RATE_LIMIT_PER_MINUTE: '3' });
  const codes = [];
  for (let i = 0; i < 5; i++) codes.push((await post(env, '/api/start', { code: 'alin-code-123' }, { ip: '10.0.0.' + i })).json.ok);
  assert.deepEqual(codes, [true, true, true, false, false]);
});

test('end acknowledges and keeps nothing (milestone 1)', async () => {
  const env = makeEnv();
  const r = await post(env, '/api/end', { code: 'alin-code-123', sessionId: 'abc', transcript: 'T: Hi\nS: Hello', durationSec: 42 });
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.data, { received: true, sessionId: 'abc', chars: 14, durationSec: 42 });
  const rows = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  assert.deepEqual(rows.results.map((x) => x.name), ['kv']);
});

test('unknown paths, other methods, broken and oversized bodies get clean errors', async () => {
  const env = makeEnv();
  assert.equal((await post(env, '/api/nothing', { code: 'alin-code-123' })).status, 404);
  assert.equal((await post(env, '/api/start', '{not json')).json.error.code, 'unauthorized');
  assert.equal((await post(env, '/api/start', 'x'.repeat(200001))).status, 413);
  const put = await worker.fetch(new Request('https://aline-talk.test/api/start', { method: 'PUT', headers: { Origin: ORIGIN } }), env);
  assert.equal(put.status, 405);
  const pre = await worker.fetch(new Request('https://aline-talk.test/api/start', { method: 'OPTIONS', headers: { Origin: ORIGIN } }), env);
  assert.equal(pre.status, 204);
});

test('server not set up: a clear error, not a crash', async () => {
  assert.equal((await post(makeEnv({ TALK_CODES: '{oops' }), '/api/start', { code: 'x' })).json.error.code, 'config_missing');
  assert.equal((await post(makeEnv({ DB: undefined }), '/api/start', { code: 'x' })).json.error.code, 'config_missing');
});

test('a long story is cut, not refused', async () => {
  const r = await post(makeEnv(), '/api/start', { code: 'alin-code-123', story: { ...story, title: 'T'.repeat(500), text: 'word '.repeat(10000) } });
  assert.equal(r.json.ok, true);
  assert.equal(r.json.data.story.title.length, 200);
});

test('the file to paste in Cloudflare matches the sources', () => {
  execFileSync(process.execPath, [new URL('../build.mjs', import.meta.url).pathname, '--check'], { stdio: 'pipe' });
});

test('the built file runs like the sources', async () => {
  const built = (await import(new URL('../dist/worker.js', import.meta.url).href)).default;
  const env = makeEnv();
  const res = await built.fetch(new Request('https://aline-talk.test/api/start', {
    method: 'POST', headers: { Origin: ORIGIN }, body: JSON.stringify({ code: 'abba-code-456' })
  }), env);
  assert.equal((await res.json()).data.user.name, 'אבא');
});
