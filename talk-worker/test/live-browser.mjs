// live-browser.mjs — the live conversation, in a real browser (Chromium), against the real talk
// server code and a fake Gemini: the live WebSocket is answered here (Playwright routeWebSocket),
// Google's REST calls (models, passage, token) by a fake fetch. The microphone is a silent fake
// device, so "the learner speaks" only when the fake teacher sends her transcription.
// Run: node talk-worker/test/live-browser.mjs   (screenshots in talk-worker/test/shots/)

import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { makeEnv } from './harness.mjs';
import worker from '../src/index.js';
import { SERVER_URL } from '../../talk/js/config.js';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/opt/npm-tools/node_modules/playwright')); }

const root = new URL('../../', import.meta.url);
const shots = new URL('./shots/', import.meta.url);
mkdirSync(shots, { recursive: true });

// A silent microphone: 2 seconds of 48 kHz silence, looped by Chromium.
const wav = new URL('silence.wav', shots).pathname;
{
  const n = 96000; const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(48000, 24); b.writeUInt32LE(96000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  writeFileSync(wav, b);
}

// Fake Google REST: models, the passage, the token (and what it was asked for).
const tokens = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.includes('/models?')) return new Response(JSON.stringify({ models: [
    { name: 'models/gemini-test-flash-lite', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-test-live', supportedGenerationMethods: ['bidiGenerateContent'] }] }));
  if (u.includes(':generateContent')) return new Response('busy', { status: 503 }); // → the prepared passage
  if (u.endsWith('/auth_tokens')) { tokens.push(JSON.parse(init.body)); return new Response(JSON.stringify({ name: 'auth_tokens/t' + tokens.length })); }
  return new Response('?', { status: 404 });
};

const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', png: 'image/png' };
const http = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = url.pathname.replace(/^\/Aline-Reading\//, '');
  if (p === '' || p.endsWith('/')) p += 'index.html';
  const file = new URL(p, root);
  if (!url.pathname.startsWith('/Aline-Reading/') || !existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': TYPES[p.split('.').pop()] || 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise((r) => http.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${http.address().port}`;
const BASE = ORIGIN + '/Aline-Reading/';
const env = makeEnv({ ALLOWED_ORIGIN: ORIGIN, GEMINI_API_KEY: 'test-key' });
const ends = [];

const browser = await chromium.launch({
  executablePath: process.env.PW_CHROMIUM || undefined,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=no-user-gesture-required']
});
let failures = 0;

// 0.3 s of 24 kHz silence, as the teacher's "audio".
const TEACHER_AUDIO = Buffer.alloc(24000 * 0.3 * 2).toString('base64');

/**
 * A fake Gemini Live. script(msg, sock) reacts to each message from the page.
 * Records every socket and message.
 */
function fakeLive(page, script) {
  const log = { sockets: [], messages: [] };
  return page.routeWebSocket(/generativelanguage\.googleapis\.com\/ws\//, (ws) => {
    const sock = { url: ws.url(), ws, closed: false };
    log.sockets.push(sock);
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      log.messages.push(msg);
      if (msg.setup) { ws.send(JSON.stringify({ setupComplete: {} })); ws.send(JSON.stringify({ sessionResumptionUpdate: { newHandle: 'handle-1', resumable: true } })); }
      script(msg, sock, log);
    });
    ws.onClose(() => { sock.closed = true; });
  }).then(() => log);
}

const say = (ws, text) => {
  ws.send(JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: TEACHER_AUDIO } }] } } }));
  ws.send(JSON.stringify({ serverContent: { outputTranscription: { text } } }));
  ws.send(JSON.stringify({ serverContent: { turnComplete: true } }));
};
const hears = (ws, text) => ws.send(JSON.stringify({ serverContent: { inputTranscription: { text } } }));
const noteOf = (m) => m.clientContent && m.clientContent.turns[0].parts[0].text;

async function scenario(name, fn) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'he-IL', permissions: ['microphone'] });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
  await page.route(SERVER_URL + '/**', async (route) => {
    const r = route.request();
    if (r.url().endsWith('/api/end')) ends.push(JSON.parse(r.postData()));
    const res = await worker.fetch(new Request(r.url(), { method: r.method(), headers: r.headers(), body: r.postData() }), env);
    await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
  });
  try {
    await fn(page);
    assert.deepEqual(errors, [], 'script errors');
    console.log('ok -', name);
  } catch (e) {
    failures++;
    console.log('not ok -', name, '\n ', String(e.stack || e).split('\n').slice(0, 6).join('\n  '));
    await page.screenshot({ path: new URL('fail-live-' + name.replace(/\W+/g, '-').slice(0, 40) + '.png', shots).pathname }).catch(() => {});
  } finally {
    await ctx.close();
  }
}

const screen = (page, s) => page.waitForSelector(`[data-screen="${s}"]:not([hidden])`, { timeout: 15000 });

await scenario('a whole conversation: setup, the teacher speaks, the learner answers, notes, tools, the end', async (page) => {
  let endTried = false;
  const log = await fakeLive(page, (msg, { ws }) => {
    const note = noteOf(msg);
    if (note === '[START]') {
      say(ws, 'Hi Kiki! Please read the passage.');
      setTimeout(() => hears(ws, 'Kiki has a busy week.'), 300);
      setTimeout(() => ws.send(JSON.stringify({ toolCall: { functionCalls: [{ id: 'p1', name: 'show_picture', args: { word: 'kite', emoji: '🪁' } }] } })), 600);
      // Too early: the page must refuse.
      setTimeout(() => { endTried = true; ws.send(JSON.stringify({ toolCall: { functionCalls: [{ id: 'e1', name: 'end_session', args: {} }] } })); }, 900);
    }
    if (note === '[MIN_TIME_REACHED]') {
      say(ws, 'Great job today! Bye!');
      setTimeout(() => ws.send(JSON.stringify({ toolCall: { functionCalls: [{ id: 'e2', name: 'end_session', args: {} }] } })), 200);
    }
  });
  await page.goto(BASE + 'talk/?k=kiki-code-111');
  await screen(page, 'session');
  assert.equal(await page.isVisible('#start-talk'), true);
  await page.click('#start-talk');
  await page.waitForSelector('#word-card:not([hidden])', { timeout: 10000 });
  assert.equal(await page.textContent('#word-text'), 'kite');
  assert.equal(await page.textContent('#word-emoji'), '🪁');
  await page.waitForFunction(() => document.querySelectorAll('#transcript li').length >= 2);
  await page.screenshot({ path: new URL('4-talking.png', shots).pathname });
  await screen(page, 'done');
  await page.screenshot({ path: new URL('5-done.png', shots).pathname });
  // What went to Gemini.
  assert.equal(log.sockets.length, 1);
  assert.match(log.sockets[0].url, /BidiGenerateContentConstrained\?access_token=auth_tokens%2Ft\d+$/);
  const setup = log.messages.find((m) => m.setup).setup;
  assert.deepEqual(setup, { model: 'models/gemini-test-live' }, 'only the model: the rest is locked in the token');
  const audio = log.messages.filter((m) => m.realtimeInput);
  assert.ok(audio.length > 10, 'microphone audio was sent: ' + audio.length);
  assert.equal(audio[0].realtimeInput.audio.mimeType, 'audio/pcm;rate=16000');
  assert.ok(Buffer.from(audio[0].realtimeInput.audio.data, 'base64').length === 1280, '40 ms of 16 kHz 16-bit');
  assert.ok(endTried);
  const tr = log.messages.filter((m) => m.toolResponse).map((m) => m.toolResponse.functionResponses[0]);
  assert.deepEqual(tr.map((r) => [r.id, r.response.result.slice(0, 7)]), [['p1', 'shown'], ['e1', 'Not yet'], ['e2', 'ok']]);
  const notes = log.messages.map(noteOf).filter(Boolean);
  assert.deepEqual(notes.slice(0, 2), ['[START]', '[MIN_TIME_REACHED]']);
  // What went to our server.
  const end = ends.at(-1);
  assert.equal(end.reason, 'teacher_end');
  assert.ok(end.activeSec >= 6, 'active ' + end.activeSec);
  assert.ok(end.turns >= 1);
  assert.match(end.transcript, /T: Hi Kiki! Please read the passage\./);
  assert.match(end.transcript, /S: Kiki has a busy week\./);
  // The token was made with the teacher's instructions for Kiki.
  assert.match(tokens.at(-1).bidiGenerateContentSetup.systemInstruction.parts[0].text, /talks by voice with Kiki/);
  assert.match(await page.textContent('#done-title'), /כל הכבוד/);
});

await scenario('long silence: the clock stops, the talk pauses (connection closed), and continues', async (page) => {
  const log = await fakeLive(page, (msg, { ws }) => {
    if (noteOf(msg) === '[START]') say(ws, 'Hi Tali! How are you?');
  });
  await page.goto(BASE + 'talk/?k=tali-code-654');
  await screen(page, 'session');
  await page.click('#start-talk');
  await page.waitForFunction(() => document.querySelector('#talk-status').textContent.includes('השעון עצר'), null, { timeout: 8000 });
  await page.waitForSelector('#pause-box:not([hidden])', { timeout: 8000 });
  await page.screenshot({ path: new URL('6-paused.png', shots).pathname });
  await page.waitForFunction(() => true);
  assert.equal(log.sockets[0].closed, true, 'no paying for silence');
  await page.click('#resume-talk');
  await page.waitForFunction(() => !document.querySelector('#talk-panel').hidden);
  await page.waitForTimeout(500);
  assert.equal(log.sockets.length, 2);
  const setups = log.messages.filter((m) => m.setup).map((m) => m.setup);
  assert.deepEqual(setups[1].sessionResumption, { handle: 'handle-1' }, 'the same conversation continues');
  assert.ok(log.messages.map(noteOf).some((n) => n && n.startsWith('[RESUMED]')));
  // Ending early needs a second press.
  await page.click('#end-talk');
  assert.match(await page.textContent('#end-talk'), /ללחוץ שוב/);
  await page.click('#end-talk');
  await screen(page, 'done');
  const end = ends.at(-1);
  assert.equal(end.reason, 'user_end');
  assert.ok(end.silenceSec >= 1, 'silence ' + end.silenceSec);
  assert.match(await page.textContent('#done-text'), /השלב לא מתקדם/);
});

await scenario('silence: the page tells the teacher [SILENCE 1], [SILENCE 2]... (she cannot hear silence)', async (page) => {
  const log = await fakeLive(page, (msg, { ws }) => {
    const n = noteOf(msg);
    if (n === '[START]') say(ws, 'Hi Kiki! What did you do today?');
    if (n === '[SILENCE 1]') say(ws, 'Are you still there?');
  });
  await page.goto(BASE + 'talk/?k=kiki-code-111');
  await screen(page, 'session');
  await page.click('#start-talk');
  await page.waitForTimeout(19000);
  const notes = log.messages.map(noteOf).filter((x) => x && x.startsWith('[SILENCE'));
  assert.deepEqual(notes, ['[SILENCE 1]', '[SILENCE 2]'], JSON.stringify(notes));
});

await scenario('every 4th teacher turn, a quiet reminder of the rules (no answer asked)', async (page) => {
  let turns = 0;
  const log = await fakeLive(page, (msg, { ws }) => {
    const n = noteOf(msg);
    if (n === '[START]') {
      const next = () => { if (turns++ < 9) { say(ws, 'Turn ' + turns); setTimeout(next, 250); } };
      next();
    }
  });
  await page.goto(BASE + 'talk/?k=kiki-code-111');
  await screen(page, 'session');
  await page.click('#start-talk');
  await page.waitForTimeout(4000);
  const quiet = log.messages.filter((m) => m.clientContent && m.clientContent.turnComplete === false);
  assert.equal(quiet.length, 2, 'after turns 4 and 8');
  assert.match(quiet[0].clientContent.turns[0].parts[0].text, /^\[REMINDER - do not answer this\]/);
});

await scenario('the connection drops by itself: the page connects again and goes on', async (page) => {
  let first = true;
  const log = await fakeLive(page, (msg, sock) => {
    if (noteOf(msg) === '[START]' && first) { first = false; setTimeout(() => sock.ws.close({ code: 1011, reason: 'boom' }), 300); }
  });
  await page.goto(BASE + 'talk/?k=kiki-code-111');
  await screen(page, 'session');
  await page.click('#start-talk');
  await page.waitForFunction(() => true);
  await page.waitForTimeout(2500);
  assert.equal(log.sockets.length, 2, 'connected again');
  assert.equal(await page.isVisible('#talk-panel'), true);
});

await scenario('loudspeaker mode: no echo cancellation, and the microphone is silent while the teacher speaks', async (page) => {
  await page.addInitScript(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (c) => { window.__constraints = c; return real(c); };
  });
  const sent = [];
  let speaking = false;
  const log = await fakeLive(page, (msg, { ws }) => {
    if (msg.realtimeInput) sent.push({ speaking, silent: /^A+=*$/.test(msg.realtimeInput.audio.data) });
    if (noteOf(msg) === '[START]') {
      speaking = true;
      // 3 seconds of the teacher's voice.
      const long = Buffer.alloc(24000 * 3 * 2).toString('base64');
      ws.send(JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: long } }] } } }));
      setTimeout(() => { speaking = false; }, 2500);
    }
  });
  await page.goto(BASE + 'talk/?k=kiki-code-111');
  await screen(page, 'session');
  assert.match(await page.textContent('#speaker'), /כבוי/);
  await page.click('#speaker');
  assert.match(await page.textContent('#speaker'), /דלוק/);
  assert.equal(await page.isVisible('#speaker-note'), true);
  await page.screenshot({ path: new URL('9-speaker.png', shots).pathname });
  await page.click('#start-talk');
  await page.waitForTimeout(2000);
  assert.equal((await page.evaluate(() => window.__constraints)).audio.echoCancellation, false);
  const during = sent.filter((x) => x.speaking);
  assert.ok(during.length > 10, 'audio kept flowing: ' + during.length);
  // Allow the first ~0.3 s (before the teacher's audio starts playing).
  assert.ok(during.slice(10).every((x) => x.silent), 'silent while the teacher speaks');
  void log;
  // Remembered on this phone.
  assert.equal(await page.evaluate(() => localStorage.getItem('talk_speaker')), '1');
});

await scenario('normal mode keeps echo cancellation on', async (page) => {
  await page.addInitScript(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (c) => { window.__constraints = c; return real(c); };
  });
  await fakeLive(page, () => {});
  await page.goto(BASE + 'talk/?k=kiki-code-111');
  await screen(page, 'session');
  await page.click('#start-talk');
  await page.waitForTimeout(800);
  assert.equal((await page.evaluate(() => window.__constraints)).audio.echoCancellation, true);
});

await scenario('without a live token the page says so, and still shows the passage', async (page) => {
  env.GEMINI_API_KEY = '';
  try {
    await page.goto(BASE + 'talk/?k=alin-code-123');
    await screen(page, 'session');
    assert.equal(await page.isVisible('#start-talk'), false);
    assert.match(await page.textContent('#live-off'), /לא מוגדרת/);
    assert.ok((await page.textContent('#passage-text')).length > 100);
  } finally {
    env.GEMINI_API_KEY = 'test-key';
  }
});

await scenario('a session end that did not reach the server is sent the next time the page opens', async (page) => {
  await page.goto(BASE + 'talk/?k=kiki-code-111');
  await screen(page, 'session');
  await page.evaluate(() => localStorage.setItem('talk_pending_end', JSON.stringify({ code: 'kiki-code-111', sessionId: 'nope', activeSec: 10, reason: 'left' })));
  const before = ends.length;
  await page.reload();
  await screen(page, 'session');
  assert.equal(ends.length, before + 1);
  assert.equal(await page.evaluate(() => localStorage.getItem('talk_pending_end')), null, 'not kept once the server answered');
});

await scenario('the voices page: hear a voice, choose it, save the teacher\'s name', async (page) => {
  const log = await fakeLive(page, (msg, { ws }) => { if (noteOf(msg) === '[START]') say(ws, 'Hi! I am your teacher.'); });
  await page.goto(BASE + 'talk/voices.html?k=kiki-code-111');
  await screen(page, 'pick');
  assert.equal(await page.inputValue('#teacher-name'), 'Miss Bella');
  const buttons = page.locator('#voices li');
  assert.ok((await buttons.count()) >= 4);
  await buttons.nth(1).locator('button').first().click();
  await page.waitForFunction(() => !document.querySelector('#voices li:nth-child(2) button').textContent.includes('…'), null, { timeout: 10000 });
  assert.equal(log.sockets.length, 1);
  assert.equal(tokens.at(-1).bidiGenerateContentSetup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Aoede');
  await page.screenshot({ path: new URL('7-voices.png', shots).pathname });
  // Saving needs the sheet (BRIDGE_URL): without it, a clear message.
  await buttons.nth(1).locator('button').nth(1).click();
  await page.waitForFunction(() => document.querySelector('#voice-msg').textContent.length > 0);
  assert.match(await page.textContent('#voice-msg'), /לא הצליחה/);
  await page.fill('#teacher-name', 'Miss 9');
  await page.click('#save-name');
  await page.waitForFunction(() => document.querySelector('#name-msg').textContent.length > 0);
  assert.match(await page.textContent('#name-msg'), /באנגלית/);
});

await browser.close();
http.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
