// browser.mjs — the real talk/ page in Chromium, against the real talk server code (in Node).
// The repository is served under /Aline-Reading/ like GitHub Pages; requests to the talk
// server's address are answered by talk-worker/src. Needs Playwright.
// Run: node talk-worker/test/browser.mjs   (screenshots go to talk-worker/test/shots/)

import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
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
const TYPES = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', png: 'image/png' };

// A stand-in for the reading app's button (spec 9.3): writes the handoff and goes to talk/.
const BUTTON_PAGE = `<!doctype html><meta charset="utf-8"><script>
  const p = new URLSearchParams(location.search);
  sessionStorage.setItem('talk_handoff', JSON.stringify({
    title: 'The Lost Kite', text: 'Ben has a red kite.\\n\\nThe wind takes it away.', child: p.get('child') || 'אלין', ts: Date.now()
  }));
  location.href = 'talk/';
</script>`;

const http = createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/Aline-Reading/__button.html') { res.writeHead(200, { 'Content-Type': TYPES.html }); return res.end(BUTTON_PAGE); }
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

const env = makeEnv({ ALLOWED_ORIGIN: ORIGIN });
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

await scenario('personal link, no story: code remembered, out of the address, sample story', async (page) => {
  await page.goto(BASE + 'talk/?k=alin-code-123');
  await visible(page, 'session');
  assert.equal(new URL(page.url()).search, '', 'the code is taken out of the address');
  assert.equal(await page.textContent('#hello'), 'שלום אלין!');
  assert.match(await page.textContent('#story-line'), /סיפור לדוגמה/);
  assert.ok((await page.textContent('#passage-text')).length > 200);
  assert.match(await page.textContent('#version'), /^v\d+\.\d+\.\d+ · שרת \d+\.\d+\.\d+$/);
  await page.screenshot({ path: new URL('1-sample-story.png', shots).pathname });
  // Opened again without the code (like from the reading app): still known.
  await page.goto(BASE + 'talk/');
  await visible(page, 'session');
  assert.equal(await page.textContent('#hello'), 'שלום אלין!');
  const keys = await storageKeys(page);
  assert.deepEqual(keys.local, ['talk_code']);
});

await scenario('from the reading app\'s button: the story that was read is continued', async (page) => {
  await page.goto(BASE + 'talk/?k=alin-code-123');
  await visible(page, 'session');
  await page.goto(BASE + '__button.html');
  await page.waitForURL(BASE + 'talk/');
  await visible(page, 'session');
  assert.equal(await page.textContent('#story-line'), 'ממשיכים את הסיפור: The Lost Kite');
  assert.equal(await page.isHidden('#other-child'), true);
  await page.screenshot({ path: new URL('2-from-button.png', shots).pathname });
  // A reload keeps the same story.
  await page.reload();
  await visible(page, 'session');
  assert.equal(await page.textContent('#story-line'), 'ממשיכים את הסיפור: The Lost Kite');
  const keys = await storageKeys(page);
  assert.ok(keys.local.every((k) => k.startsWith('talk_')) && keys.session.every((k) => k.startsWith('talk_')), JSON.stringify(keys));
});

await scenario('the code decides: a story read as someone else is shown with a note', async (page) => {
  await page.goto(BASE + 'talk/?k=abba-code-456');
  await visible(page, 'session');
  await page.goto(BASE + '__button.html?child=' + encodeURIComponent('אלין'));
  await page.waitForURL(BASE + 'talk/');
  await visible(page, 'session');
  assert.equal(await page.textContent('#hello'), 'שלום אבא!');
  assert.equal(await page.isVisible('#other-child'), true);
  assert.match(await page.textContent('#other-child'), /נקרא בתור אלין.*בתור אבא/);
  await page.screenshot({ path: new URL('3-other-user.png', shots).pathname });
});

await scenario('the page registers no service worker (contract §3)', async (page) => {
  await page.goto(BASE + 'talk/?k=alin-code-123');
  await visible(page, 'session');
  assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
});

await scenario('"back to reading" goes to the reading app\'s address', async (page) => {
  await page.goto(BASE + 'talk/?k=alin-code-123');
  await visible(page, 'session');
  // Stop the reading app itself from loading: only the address matters here.
  await page.route(BASE, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: 'reading app' }));
  await page.click('#back');
  await page.waitForURL(BASE);
});

await browser.close();
http.close();
console.log(failures ? `${failures} failed` : 'all passed');
process.exit(failures ? 1 : 0);
