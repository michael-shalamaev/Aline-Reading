// System tests: the real page + real server code, with the failures real phones meet.
// Run: npm run test:e2e
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, toFirstPage, readPage, BACKEND } from './harness.mjs';
import { tokenize } from '../../js/text.js';

const attemptsOf = async (app, i) => (await app.session()).pages[i].attempts;
const savedOk = (app) => app.page.waitForFunction(() =>
  !document.querySelector('#after-result').disabled && document.querySelector('#save-state').textContent === '', null, { timeout: 15000 });
/** Waits (up to 15 s) until the server's state satisfies check. */
async function until(check, what) {
  for (let t = 0; t < 150; t++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.fail('timed out waiting for: ' + what);
}
const phoneRows = async (app) => (await app.errorRows()).filter((r) => String(r[2]).startsWith('טלפון'));

test('the real incident: reading saved, but Google answered with its HTML page — retried, counted once, reported', async () => {
  const app = await startApp({ fault: (r, n) => (r.action === 'submitPage' && n === 1 ? { html: 'after' } : null) });
  try {
    await toFirstPage(app);
    await readPage(app);
    await until(async () => (await attemptsOf(app, 0)) === 1, 'saved');
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await attemptsOf(app, 0)), 1, 'the retry did not count the page twice');
    const row = (await phoneRows(app)).find((r) => r[2] === 'טלפון: submitPage (retried)');
    assert.ok(row, 'reported to the errors tab');
    assert.match(row[3], /^server_html/);
    assert.match(row[4], /title "Error"/, 'the details say what Google sent');
    assert.match(row[4], /\[api\]/, 'with the last log lines');
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});

test('saving keeps trying in the background while she goes on; counted once', async () => {
  const app = await startApp({ fault: (r, n) => (r.action === 'submitPage' && n <= 3 ? { html: 'after' } : null) });
  try {
    await toFirstPage(app);
    await readPage(app);
    assert.equal(await app.page.isDisabled('#after-result'), false, 'no waiting for the server');
    await app.page.click('#after-result');
    await app.screen('question');
    await until(() => app.counts.submitPage >= 4, 'tried until the answer came through');
    assert.equal((await attemptsOf(app, 0)), 1);
  } finally { await app.close(); }
});

test('going on before the save is done: the next page waits its turn, nothing out of step', async () => {
  const app = await startApp({ timeoutMs: 15000, fault: (r) => (r.action === 'submitPage' ? { delayMs: 2500 } : null) });
  try {
    await toFirstPage(app);
    await readPage(app);
    const t0 = Date.now();
    await app.page.click('#after-result');
    await app.screen('question');
    await app.page.click('.option[data-i="1"]');
    await app.page.waitForSelector('.next:not([hidden])');
    assert.ok(Date.now() - t0 < 1500, 'no waiting between result, question and answer');
    await app.page.click('.next');
    await app.screen('prep');
    await readPage(app);
    await until(async () => (await attemptsOf(app, 1)) === 1, 'page 2 saved');
    assert.equal((await attemptsOf(app, 0)), 1);
    assert.deepEqual((await app.session()).pages[0].answered, { choice: 1, correct: true });
    assert.equal((await phoneRows(app)).length, 0, 'no errors at all');
  } finally { await app.close(); }
});

test('a reading that can never be saved: she is brought back to that page, not stuck', async () => {
  const app = await startApp({ fault: (r) => (r.action === 'submitPage' && r.page === 0 ? { html: 'before' } : null) });
  try {
    await toFirstPage(app);
    await readPage(app);
    await app.page.click('#after-result');
    await app.screen('question');
    await app.page.click('.option[data-i="1"]');
    await app.page.waitForSelector('.next:not([hidden])');
    await app.page.click('.next');
    await app.screen('prep');
    await app.page.click('#go-read');
    // page 2 cannot start while page 1 is not saved → back to where the server is: page 1
    await app.page.waitForFunction(() => /עמוד 1 /.test(document.querySelector('#prep-label')?.textContent || '') &&
      !document.querySelector('[data-screen="prep"]').hidden, null, { timeout: 40000 });
    assert.notEqual(await app.visible(), 'error');
  } finally { await app.close(); }
});

test('starting a page fails twice: error screen, "try again" asks the server and the page starts', async () => {
  const app = await startApp({ fault: (r, n) => (r.action === 'startPage' && n <= 2 ? { html: 'after' } : null) });
  try {
    await toFirstPage(app);
    await app.page.click('#go-read');
    await app.screen('error');
    assert.match(await app.page.textContent('#error-text'), /גוגל/);
    await app.shot('f2-error-html');
    const inits = app.counts.init;
    await app.page.click('#error-retry');
    await app.screen('prep');
    assert.equal(app.counts.init, inits + 1, 'went back to the server for the state');
    await readPage(app);
    await until(async () => (await attemptsOf(app, 0)) === 1, 'saved');
    const where = (await phoneRows(app)).map((r) => r[2]);
    assert.ok(where.includes('טלפון: startPage'), 'the error screen itself was reported: ' + where);
  } finally { await app.close(); }
});

test('out of step (page already read elsewhere / answer lost): no error screen, continues where the server is', async () => {
  const app = await startApp();
  try {
    await toFirstPage(app);
    // Page 1 is read and saved, but the phone never heard back.
    await app.call({ action: 'startPage', page: 0, k: app.code });
    const words = tokenize((await app.session()).story.pages[0].text).map(() => 'ok');
    await app.call({ action: 'submitPage', page: 0, k: app.code, words, insertions: 0 });
    assert.equal((await app.session()).pages[0].attempts, 1);
    await app.page.click('#go-read');
    await app.screen('question');
    assert.notEqual(await app.visible(), 'error');
    const row = (await phoneRows(app)).find((r) => /resync/.test(r[2]));
    assert.ok(row && /page_not_allowed/.test(row[3]), 'reported as a resync');
  } finally { await app.close(); }
});

test('slow server: first try times out, second works; the page counts once', async () => {
  const app = await startApp({
    timeoutMs: 1500,
    fault: (r, n) => (r.action === 'startPage' && n === 1 ? { delayMs: 2200 } : null)
  });
  try {
    await toFirstPage(app);
    await readPage(app);
    await until(async () => (await attemptsOf(app, 0)) === 1, 'saved');
    assert.equal(app.counts.startPage, 2);
    assert.equal((await attemptsOf(app, 0)), 1);
  } finally { await app.close(); }
});

test('answer lost every time, the app is closed and opened again: continues at the question, nothing lost', async () => {
  const app = await startApp({ fault: (r) => (r.action === 'submitPage' ? { drop: 'after' } : null) });
  try {
    await toFirstPage(app);
    await readPage(app);
    await until(async () => (await attemptsOf(app, 0)) === 1, 'the server has it, though the phone never heard');
    await app.open();
    await app.screen('question');
    assert.equal((await attemptsOf(app, 0)), 1);
  } finally { await app.close(); }
});

test('microphone: listens at once, without waiting for a slow server; the reading is saved after it answers', async () => {
  const app = await startApp({ timeoutMs: 15000, fault: (r) => (r.action === 'startPage' ? { delayMs: 5000 } : null) });
  try {
    await toFirstPage(app);
    await new Promise((r) => setTimeout(r, 300)); // the token prefetched on this screen
    const t0 = Date.now();
    await app.page.evaluate(() => { window.__fakeReading = { skip: [], mis: [], perWordMs: 20 }; });
    await app.page.click('#go-read');
    await app.page.waitForSelector('#ready-banner:not([hidden])');
    const waited = Date.now() - t0;
    assert.ok(waited < 1500, `mic ready after ${waited}ms with a 5000ms server`);
    await app.screen('result');
    await until(async () => (await attemptsOf(app, 0)) === 1, 'saved after the slow start');
    assert.ok((await app.session()).pages[0].best.durSec >= 1, 'duration measured on the phone');
  } finally { await app.close(); }
});

test('the server cannot start the page while she already reads: listening stops, error screen, nothing saved', async () => {
  const app = await startApp({ fault: (r) => (r.action === 'startPage' ? { delayMs: 400, html: 'before' } : null) });
  try {
    await toFirstPage(app);
    await app.page.evaluate(() => { window.__fakeReading = { skip: [], mis: [], perWordMs: 300 }; });
    await app.page.click('#go-read');
    await app.screen('error');
    assert.equal((await attemptsOf(app, 0)), 0);
  } finally { await app.close(); }
});

test('Microsoft drops the connection mid-page, twice: not counted, reported; she reads the page again and it counts once', async () => {
  const app = await startApp();
  try {
    await toFirstPage(app);
    await app.page.evaluate(() => { window.__fakeReading = { skip: [], mis: [], cancelAt: 5 }; });
    await app.page.click('#go-read');
    await app.page.waitForFunction(() => /נקטעה/.test(document.querySelector('#mic-state').textContent));
    await app.shot('f3-speech-dropped');
    assert.equal(await app.page.textContent('#done-reading'), 'לקרוא שוב');
    // Dropped again on the second go.
    await app.page.click('#done-reading');
    await app.page.waitForFunction(() => /נקטעה/.test(document.querySelector('#mic-state').textContent) &&
      document.querySelector('#done-reading').textContent === 'לקרוא שוב');
    // Third go works.
    await app.page.evaluate(() => { window.__fakeReading = { skip: [], mis: [] }; });
    await app.page.click('#done-reading');
    await app.screen('reading');
    await app.page.waitForFunction(() => document.querySelector('#done-reading').textContent === 'סיימתי' && !document.querySelector('#done-reading').disabled);
    await app.page.waitForTimeout(1200);
    await app.page.click('#done-reading');
    await app.screen('result');
    await app.page.waitForTimeout(600);
    assert.equal(app.calls.filter((c) => c.action === 'submitPage').length, 1, 'the dropped readings were never sent');
    assert.equal(await attemptsOf(app, 0), 1);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await phoneRows(app)).filter((r) => r[2] === 'טלפון: reading: speech stopped').length, 2);
  } finally { await app.close(); }
});

test('an error report that could not be sent waits on the phone and goes later', async () => {
  const app = await startApp({
    fault: (r, n) => {
      if (r.action === 'startPage' && n <= 2) return { html: 'before' };
      if (r.action === 'clientError' && n <= 2) return { drop: 'before' };
      return null;
    }
  });
  try {
    await toFirstPage(app);
    await app.page.click('#go-read');
    await app.screen('error');
    assert.equal((await phoneRows(app)).length, 0, 'not sent yet');
    await app.page.click('#error-retry');
    await app.screen('preview'); // the page never started on the server, so back to the story preview
    await new Promise((r) => setTimeout(r, 800));
    assert.ok((await phoneRows(app)).length >= 1, 'sent after the next successful start');
  } finally { await app.close(); }
});

/** From a page's result to its question, answered with option `choice`; returns ms until feedback. */
async function answer(app, choice) {
  await app.page.click('#after-result');
  await app.screen('question');
  const t0 = Date.now();
  await app.page.click(`.option[data-i="${choice}"]`);
  await app.page.waitForSelector('.next:not([hidden])');
  return Date.now() - t0;
}

test('questions: right/wrong shows at once even when the server takes 6 seconds; saved in the background', async () => {
  const app = await startApp({ timeoutMs: 15000, fault: (r) => (r.action === 'answer' ? { delayMs: 6000 } : null) });
  try {
    await toFirstPage(app);
    await readPage(app);
    const ms = await answer(app, 1);
    assert.ok(ms < 1000, `feedback after ${ms}ms`);
    assert.match(await app.page.textContent('.feedback'), /נכון/);
    await app.page.click('.next');
    await app.screen('prep');
    await new Promise((r) => setTimeout(r, 6500));
    assert.deepEqual((await app.session()).pages[0].answered, { choice: 1, correct: true }, 'the server has it');
  } finally { await app.close(); }
});

test('an answer whose every save fails goes along with summing up: not asked again, summary shown', async () => {
  // Page 1's answer fails every time on its own; the rest work.
  const app = await startApp({ fault: (r) => (r.action === 'answer' && r.kind === 'page' && r.page === 0 ? { html: 'before' } : null) });
  try {
    await toFirstPage(app);
    for (let i = 0; i < 5; i++) {
      await app.screen('prep');
      await readPage(app);
      await answer(app, 1);
      await app.page.click('.next');
    }
    for (let f = 0; f < 3; f++) {
      await app.screen('question');
      await app.page.click('.option[data-i="1"]');
      await app.page.waitForSelector('.next:not([hidden])');
      await app.page.click('.next');
    }
    await app.screen('summary', 40000);
    assert.deepEqual((await app.session()).pages[0].answered, { choice: 1, correct: true });
  } finally { await app.close(); }
});

test('reading "Natasha" instead of "Mia": marked as another word, one error; counts wait for the summary', async () => {
  const app = await startApp();
  try {
    await toFirstPage(app);
    await readPage(app, { skip: [3], mis: [], replace: { 0: 'Natasha' } });
    await until(async () => (await attemptsOf(app, 0)) === 1, 'saved');
    const cls = await app.page.$eval('#result-text .w[data-i="0"]', (e) => e.className);
    assert.match(cls, /st-sub/);
    assert.match(await app.page.$eval('#result-text .w[data-i="3"]', (e) => e.className), /st-om/);
    assert.equal(await app.page.isVisible('#result-kinds'), false, 'kinds and counts wait for the summary');
    await app.shot('f4-another-word');
    const a = (await app.session()).pages[0].best;
    assert.equal(a.sub, 1);
    assert.equal(a.errors, 2);
  } finally { await app.close(); }
});

test('summing up: Google returns its error page though the story was finished — the summary still shows', async () => {
  const app = await startApp({ fault: (r, n) => (r.action === 'finish' && n === 1 ? { html: 'after' } : null) });
  try {
    await toFirstPage(app);
    // Everything but the last question is done (as if read on this phone earlier).
    const k = app.code;
    const st = (await app.session()).story;
    for (const [i, pg] of st.pages.entries()) {
      await app.call({ action: 'startPage', page: i, k });
      await app.call({ action: 'submitPage', page: i, k, words: tokenize(pg.text).map(() => 'ok'), insertions: 0, attemptId: 'x' + i });
      await app.call({ action: 'answer', kind: 'page', page: i, choice: 1, k });
    }
    for (const f of [0, 1]) await app.call({ action: 'answer', kind: 'final', index: f, choice: 1, k });
    await app.open();
    await app.screen('question');
    await app.page.click('.option[data-i="1"]');
    await app.page.waitForSelector('.next:not([hidden])');
    await app.page.click('.next');
    await app.screen('summary', 20000);
    assert.equal((await app.mails()).length, 1, 'one mail, not two');
  } finally { await app.close(); }
});

test('the countdown clock: a slow answer from Google does not move it', async () => {
  const skew = 5 * 60000; // the phone's clock is 5 minutes behind the server's
  const app = await startApp({
    timeoutMs: 15000,
    realClockSkewMs: skew,
    fault: (r) => (r.action === 'startPage' ? { delayAfterMs: 4000 } : null)
  });
  try {
    await toFirstPage(app);
    const offset = () => app.page.evaluate(async () => (await import('/js/api.js')).serverNow() - Date.now());
    const before = await offset();
    assert.ok(Math.abs(before - skew) < 1000, `offset ${before}`);
    // A slow reading; the page's start answer comes back 4 seconds after the server's time.
    await app.page.evaluate(() => { window.__fakeReading = { skip: [], mis: [], perWordMs: 150 }; });
    await app.page.click('#go-read');
    await new Promise((r) => setTimeout(r, 5000));
    const after = await offset();
    assert.ok(Math.abs(after - skew) < 1000, `offset moved to ${after} (error ${after - skew}ms)`);
  } finally { await app.close(); }
});

test('final answers that failed to save are sent again before summing up; the questions are not asked twice', async () => {
  let finalTries = 0;
  const app = await startApp({
    fault: (r) => (r.action === 'answer' && r.kind === 'final' && ++finalTries <= 18 ? { html: 'before' } : null)
  });
  try {
    await toFirstPage(app);
    const k = app.code;
    const st = (await app.session()).story;
    for (const [i, pg] of st.pages.entries()) {
      await app.call({ action: 'startPage', page: i, k });
      await app.call({ action: 'submitPage', page: i, k, words: tokenize(pg.text).map(() => 'ok'), insertions: 0, attemptId: 'x' + i });
      await app.call({ action: 'answer', kind: 'page', page: i, choice: 1, k });
    }
    await app.open();
    const asked = [];
    for (let f = 0; f < 3; f++) {
      await app.screen('question');
      asked.push(await app.page.textContent('#q-label'));
      await app.page.click('.option[data-i="1"]');
      await app.page.waitForSelector('.next:not([hidden])');
      await app.page.click('.next');
    }
    await app.screen('summary', 40000);
    assert.equal(asked.length, 3);
    assert.ok((await app.session()).finalAnswers.every((a) => a && a.choice === 1));
  } finally { await app.close(); }
});

test('a topic Gemini refuses: back to choosing a topic with a clear message, then another topic works', async () => {
  const app = await startApp({ serverOpts: { blockTopic: 'אח ואחות' } });
  try {
    await app.open();
    await app.screen('topic');
    await app.page.fill('#topic', 'על יחסים של אח ואחות');
    await app.page.click('#make-story');
    await app.page.waitForFunction(() => /לא הסכים/.test(document.querySelector('#regen-info').textContent));
    assert.equal(await app.visible(), 'topic');
    await app.shot('f5-topic-blocked');
    await app.page.fill('#topic', 'a brother and a sister build a treehouse');
    await app.page.click('#make-story');
    await app.screen('preview');
  } finally { await app.close(); }
});

test('Google hands back the answer to an empty request (a ping) instead of summing up: retried, summary shows', async () => {
  const app = await startApp({
    fault: (r, n) => (r.action === 'finish' && n === 1 ? { replace: () => ({ ok: true, a: 'ping', v: 'x', t: Date.now(), data: { version: 'x', time: new Date().toISOString() } }) } : null)
  });
  try {
    await toFirstPage(app);
    const k = app.code;
    const st = (await app.session()).story;
    for (const [i, pg] of st.pages.entries()) {
      await app.call({ action: 'startPage', page: i, k });
      await app.call({ action: 'submitPage', page: i, k, words: tokenize(pg.text).map(() => 'ok'), insertions: 0, attemptId: 'x' + i });
      await app.call({ action: 'answer', kind: 'page', page: i, choice: 1, k });
    }
    for (const f of [0, 1]) await app.call({ action: 'answer', kind: 'final', index: f, choice: 1, k });
    await app.open();
    await app.screen('question');
    await app.page.click('.option[data-i="1"]');
    await app.page.waitForSelector('.next:not([hidden])');
    await app.page.click('.next');
    await app.screen('summary', 20000);
    assert.match(await app.page.textContent('#summary-body'), /דיוק/);
    assert.ok((await phoneRows(app)).some((r) => /wrong_answer/.test(r[3])), 'reported');
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});

test('reading a phrase again is no error; words not in the text are listed under the result', async () => {
  const app = await startApp();
  try {
    await toFirstPage(app);
    // After word 7 she goes back and reads words 4-7 again, and later says two words that are not in the text.
    const ref = tokenize((await app.session()).story.pages[0].text).map((w) => w.toLowerCase());
    await readPage(app, { skip: [], mis: [], insert: { 7: ref.slice(4, 8), 20: ['banana', 'robot'] } });
    assert.match(await app.page.textContent('#result-extra'), /banana, robot/);
    await until(async () => (await attemptsOf(app, 0)) === 1, 'saved');
    assert.equal((await app.session()).pages[0].best.ins, 2, 'only the two words not in the text');
    await app.shot('f6-extra-words');
  } finally { await app.close(); }
});

test('the app is closed while summing up: the server has already summed the story up', async () => {
  const app = await startApp({ fault: (r) => (r.action === 'finish' ? { drop: 'before' } : null) });
  try {
    await toFirstPage(app);
    const k = app.code;
    const st = (await app.session()).story;
    for (const [i, pg] of st.pages.entries()) {
      await app.call({ action: 'startPage', page: i, k });
      await app.call({ action: 'submitPage', page: i, k, words: tokenize(pg.text).map(() => 'ok'), insertions: 0, attemptId: 'x' + i });
      await app.call({ action: 'answer', kind: 'page', page: i, choice: 1, k });
    }
    for (const f of [0, 1]) await app.call({ action: 'answer', kind: 'final', index: f, choice: 1, k });
    await app.open();
    await app.screen('question');
    await app.page.click('.option[data-i="1"]');
    await app.page.waitForSelector('.next:not([hidden])');
    await app.page.click('.next');
    await app.screen('loading'); // "מסכמים…": the summing-up request never gets through
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await app.session()).finished, true, 'summed up by the last answer');
    assert.equal((await app.mails()).length, 1);
    await app.close();
  } catch (e) { await app.close(); throw e; }
});

test('Google very slow, the app closed with readings still waiting: sent on the next open, nothing lost', async () => {
  let slow = true;
  const app = await startApp({
    timeoutMs: 30000,
    fault: (r) => (slow && ['startPage', 'submitPage', 'answer'].includes(r.action) ? { delayMs: 20000 } : null)
  });
  try {
    await toFirstPage(app);
    await readPage(app);           // page 1: start and save are stuck waiting for Google
    await answer(app, 1);
    await app.page.click('.next');
    await app.screen('prep');
    await readPage(app);           // page 2 read too, all still waiting
    assert.equal((await app.session()).pages[0].attempts, 0, 'nothing reached the server yet');
    slow = false;
    await app.open();              // closed and opened again
    await app.screen('question', 30000);
    const s = (await app.session());
    assert.equal(s.pages[0].attempts, 1, 'page 1 saved from the outbox');
    assert.equal(s.pages[1].attempts, 1, 'page 2 saved from the outbox');
    assert.deepEqual(s.pages[0].answered, { choice: 1, correct: true });
    assert.match(await app.page.textContent('#q-label'), /עמוד 2/, 'continues at page 2\'s question');
  } finally { await app.close(); }
});

test('one phone can switch servers with its link (remembered); the others stay on the default', async () => {
  const app = await startApp();
  try {
    await app.open('&server=new');
    await app.screen('topic');
    assert.equal(app.calls.at(-1).host, 'new.test');
    assert.doesNotMatch(app.page.url(), /server=/, 'the switch is taken out of the address');
    await app.page.goto('http://app.test/');
    await app.screen('topic');
    assert.equal(app.calls.at(-1).host, 'new.test', 'remembered');
    await app.page.goto('http://app.test/?server=old');
    await app.screen('topic');
    assert.equal(app.calls.at(-1).host, 'script.test');
  } finally { await app.close(); }
});

test('quiet for a while: listening pauses (no billing); "continue" goes on from the same word, and the page counts whole', async () => {
  const app = await startApp({ silenceMs: 700 });
  try {
    await toFirstPage(app);
    await app.page.evaluate(() => { window.__fakeReadFrom = 0; window.__fakeReading = { skip: [], mis: [], silentAfter: 9 }; });
    const t0 = Date.now();
    await app.page.click('#go-read');
    await app.screen('reading');
    await app.page.waitForSelector('#resume-reading:not([hidden])', { timeout: 5000 });
    assert.equal(await app.page.isVisible('#mic-state'), false);
    assert.match(await app.page.textContent('#ready-banner'), /היה שקט/);
    await app.shot('f4-paused-after-silence');
    await app.page.waitForTimeout(3000); // a long pause: not reading time
    await app.page.click('#resume-reading');
    await app.page.waitForSelector('#resume-reading', { state: 'hidden' });
    await app.screen('result', 15000);
    const wallSec = (Date.now() - t0) / 1000;
    await app.page.waitForTimeout(600);
    assert.equal(app.calls.filter((c) => c.action === 'submitPage').length, 1);
    assert.equal(await app.page.locator('#result-text .w:not(.st-ok)').count(), 0, 'the words read before and after the pause all count');
    await app.mails(); // lets the rows reach the sheet
    const row = app.server.book().getSheetByName('עמודים').rows().slice(1).pop();
    assert.ok(row[12] <= wallSec - 2.5, `paused time is not reading time: ${row[12]}s of ${wallSec}s`);
    assert.deepEqual(app.errors, []);
  } finally { await app.close(); }
});

test('prep words show their meaning; hints have no limit and a hint said well is no error; no score after a page', async () => {
  const app = await startApp();
  try {
    await toFirstPage(app);
    assert.match(await app.page.textContent('#prep-words'), /dragon.*דרקון/s);
    await app.page.evaluate(() => { window.__fakeReading = { skip: [], mis: [], perWordMs: 150 }; });
    await app.page.click('#go-read');
    await app.screen('reading');
    await app.page.waitForFunction(() => !document.querySelector('#done-reading').disabled);
    for (const k of [3, 4, 5, 6, 7]) await app.page.click(`#page-text .w[data-i="${k}"]`); // five hints: more than the old three
    await app.screen('result', 30000);
    assert.equal(await app.page.isVisible('#result-score'), false, 'no score after a page');
    assert.equal(await app.page.isVisible('#result-kinds'), false);
    assert.doesNotMatch(await app.page.textContent('#result-line'), /\d/, 'no numbers after a page');
    assert.equal(await app.page.locator('#result-text .w.st-hint').count(), 5, 'all five hints taken');
    await app.page.waitForTimeout(800);
    const best = (await app.session()).pages[0].best;
    assert.equal(best.errors, 0, 'hinted words said well are no errors: ' + JSON.stringify(best));
    assert.equal(best.hint, 5);
    // (The test browser has no real speech voice: "say the word" errors there are expected.)
    assert.deepEqual(app.errors.filter((e) => !/SpeechSynthesis/.test(e)), []);
  } finally { await app.close(); }
});

test('a tapped word shows its meaning at once, in a bubble that moves nothing (new server)', async () => {
  const app = await startApp();
  try {
    await toFirstPage(app);
    await app.page.evaluate(() => { window.__fakeReading = { skip: [], mis: [], perWordMs: 150 }; });
    await app.page.click('#go-read');
    await app.screen('reading');
    await app.page.waitForFunction(() => !document.querySelector('#done-reading').disabled);
    const before = await app.page.$eval('#page-text', (e) => e.getBoundingClientRect().height);
    const word = (await app.page.textContent('#page-text .w[data-i="3"]')).toLowerCase().replace(/['’]/g, '');
    const t0 = Date.now();
    await app.page.click('#page-text .w[data-i="3"]');
    if (BACKEND === 'worker') {
      await app.page.waitForSelector('.gloss:not([hidden])', { timeout: 1000 });
      assert.equal(await app.page.textContent('.gloss'), 'פירוש-' + word);
      assert.ok(Date.now() - t0 < 1000, 'at once: it was already on the phone');
      assert.equal(await app.page.$eval('#page-text', (e) => e.getBoundingClientRect().height), before, 'the text did not move');
      await app.page.waitForSelector('.gloss', { state: 'hidden', timeout: 5000 }); // goes away by itself
    } else {
      await app.page.waitForTimeout(500);
      assert.equal(await app.page.isVisible('.gloss'), false, 'the old server has no glossary: nothing shows, nothing breaks');
    }
    await app.screen('result', 30000);
    // Under the result: the words she asked to hear (only those), to hear again, with their meaning.
    assert.match(await app.page.textContent('#practice h3'), /המילים שביקשת לשמוע/);
    assert.equal(await app.page.locator('#practice li').count(), 1);
    assert.equal((await app.page.textContent('#practice .pw')).toLowerCase().replace(/['’]/g, ''), word);
    assert.equal(await app.page.locator('#practice [data-act="try"]').count(), 0, 'no more trying each missed word');
    if (BACKEND === 'worker') assert.equal(await app.page.textContent('#practice .meaning'), 'פירוש-' + word);
    assert.deepEqual(app.errors.filter((e) => !/SpeechSynthesis/.test(e)), []);
  } finally { await app.close(); }
});
