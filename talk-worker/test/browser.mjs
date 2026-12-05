// browser.mjs — the real talk/ page in Chromium, against the real talk server code (in Node).
// The repository is served under /Aline-Reading/ like GitHub Pages; requests to the talk
// server's address are answered by talk-worker/src. Needs Playwright.
// Run: node talk-worker/test/browser.mjs   (screenshots go to talk-worker/test/shots/)

import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { makeEnv, post as apiPost, clock } from './harness.mjs';
import worker from '../src/index.js';
import { SERVER_URL } from '../../talk/js/config.js';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/opt/npm-tools/node_modules/playwright')); }

const root = new URL('../../', import.meta.url);
const shots = new URL('./shots/', import.meta.url);
mkdirSync(shots, { recursive: true });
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

const env = makeEnv({ ALLOWED_ORIGIN: ORIGIN, TEST_ANALYSIS: '1' });
const serverCalls = [];

const browser = await chromium.launch({ executablePath: process.env.PW_CHROMIUM || undefined });
let failures = 0;

async function scenario(name, fn) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, locale: 'he-IL' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  // Google Fonts are not reachable here; the page must work without them.
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
  await page.route(SERVER_URL + '/**', async (route) => {
    const r = route.request();
    serverCalls.push(new URL(r.url()).pathname);
    const res = await worker.fetch(new Request(r.url(), { method: r.method(), headers: r.headers(), body: r.postData() }), env);
    await route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
  });
  try {
    await fn(page);
    assert.deepEqual(errors, [], 'script errors');
    console.log('ok -', name);
  } catch (e) {
    failures++;
    console.log('not ok -', name, '\n ', e.message.split('\n').join('\n  '));
    await page.screenshot({ path: new URL('fail-' + name.replace(/\W+/g, '-') + '.png', shots).pathname }).catch(() => {});
  } finally {
    await ctx.close();
  }
}

const visible = (page, screen) => page.waitForSelector(`[data-screen="${screen}"]:not([hidden])`, { timeout: 5000 });
const storageKeys = (page) => page.evaluate(() => ({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) }));

await scenario('no code: the page says the link is wrong and asks nothing of the server', async (page) => {
  const before = serverCalls.length;
  await page.goto(BASE + 'talk/');
  await visible(page, 'error');
  assert.match(await page.textContent('#error-text'), /הקישור לא תקין/);
  assert.equal(serverCalls.length, before);
});

await scenario('wrong code: refused by the server', async (page) => {
  await page.goto(BASE + 'talk/?k=wrong-code');
  await visible(page, 'error');
  assert.match(await page.textContent('#error-text'), /הקישור לא תקין/);
});

await scenario('personal link: code remembered and out of the address; the user is the hero', async (page) => {
  await page.goto(BASE + 'talk/?k=alin-code-123');
  await visible(page, 'session');
  assert.equal(new URL(page.url()).search, '', 'the code is taken out of the address');
  assert.equal(await page.textContent('#hello'), 'שלום אלין!');
  assert.match(await page.textContent('#passage-text'), /^Alin has a busy week/);
  assert.match(await page.textContent('#session-line'), /^שיחת היכרות · לפחות 8 דקות$/);
  assert.equal(await page.locator('#passage-text mark').count(), 0);
  assert.match(await page.textContent('#version'), /^v\d+\.\d+\.\d+ · שרת \d+\.\d+\.\d+$/);
  await page.screenshot({ path: new URL('1-alin.png', shots).pathname });
  // Opened again without the code: still known.
  await page.goto(BASE + 'talk/');
  await visible(page, 'session');
  assert.equal(await page.textContent('#hello'), 'שלום אלין!');
  const keys = await storageKeys(page);
  assert.deepEqual(keys, { local: ['talk_code'], session: [] });
});

await scenario('another user on another phone gets their own name and passage', async (page) => {
  await page.goto(BASE + 'talk/?k=abba-code-456');
  await visible(page, 'session');
  assert.equal(await page.textContent('#hello'), 'שלום אבא!');
  assert.match(await page.textContent('#passage-text'), /^אבא has a busy week/);
  assert.match(await page.textContent('#passage-text'), /\bhis room\b/);
  await page.screenshot({ path: new URL('2-abba.png', shots).pathname });
});

await scenario('an inactive user is told the talk is off', async (page) => {
  await page.goto(BASE + 'talk/?k=off-code-789');
  await visible(page, 'error');
  assert.match(await page.textContent('#error-text'), /כבויה/);
});

await scenario('stage 1: the structure is highlighted in the passage', async (page) => {
  // Two diagnostic sessions on two days (made-up analyses), then the first unit starts.
  const day = (d) => Date.UTC(2027, 0, d, 10);
  for (const d of [1, 2]) {
    clock.now = () => day(d);
    const st = await apiPost(env, '/api/start', { code: 'dana-code-321' }, { origin: ORIGIN });
    clock.now = () => day(d) + 1800000;
    await apiPost(env, '/api/end', { code: 'dana-code-321', sessionId: st.json.data.sessionId, durationSec: 1800, analysis: { goalMet: true, structures: {} } }, { origin: ORIGIN });
  }
  clock.now = () => day(3);
  await page.goto(BASE + 'talk/?k=dana-code-321');
  await visible(page, 'session');
  clock.now = () => Date.now();
  assert.match(await page.textContent('#session-line'), /^שלב 1 · to be \(present\) · לפחות 8 דקות$/);
  const marks = await page.locator('#passage-text mark').allTextContents();
  assert.ok(marks.length >= 6, String(marks));
  assert.ok(marks.every((m) => /^(is|am|are|Are)$/.test(m)), String(marks));
  assert.doesNotMatch(await page.textContent('#passage-text'), /\[\[|\]\]/);
  await page.screenshot({ path: new URL('3-stage1-highlight.png', shots).pathname });
});

await scenario('the transcript page shows a kept transcript by its link, and nothing without the key', async (page) => {
  const { saveTranscript, ensureSchema } = await import('../src/store.js');
  await ensureSchema(env.DB);
  await saveTranscript(env.DB, { session: 'sess1', user: 'x', key: 'k'.repeat(32), text: 'T: Hi! What did you do today?\nS: I played football.', until: Date.now() + 86400000 });
  await page.goto(BASE + 'talk/transcript.html?s=sess1&t=' + 'k'.repeat(32));
  await visible(page, 'show');
  assert.deepEqual(await page.locator('#lines li').allTextContents(), ['Hi! What did you do today?', 'I played football.']);
  assert.deepEqual(await page.locator('#lines li').evaluateAll((els) => els.map((e) => e.className)), ['T', 'S']);
  await page.screenshot({ path: new URL('8-transcript.png', shots).pathname });
  await page.goto(BASE + 'talk/transcript.html?s=sess1&t=wrong');
  await visible(page, 'error');
  assert.match(await page.textContent('#error-text'), /לא נמצא/);
});

await scenario('the page registers no service worker', async (page) => {
  await page.goto(BASE + 'talk/?k=alin-code-123');
  await visible(page, 'session');
  assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
});

await browser.close();
http.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
