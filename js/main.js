// main.js — the flow between screens. Each screen function does one step and
// hands over to the next. All server calls go through api.js, all speech through speech.js.

import { VERSION, AUTO_STOP_AFTER_LAST_WORD_MS, MAX_PAGE_MS, SILENCE_PAUSE_MS } from './config.js';
import { call, hasCode, ApiError, serverNow, sendOutbox, outboxSize } from './api.js';
import { state, story, pageCount, nextStep } from './state.js';
import { tokenize } from './text.js';
import { alignPage, followPosition, summarize, pageBelow } from './scoring.js';
import { renderPage, setPosition, markHint, showStatuses, onWordTap } from './reader.js';
import { renderPrep, renderHeardWords } from './practice.js';
import { loadGlossary, showMeaning, hideMeaning, meaningOf, afterGlossary } from './glossary.js';
import { askQuestion } from './quiz.js';
import { checkAnswer } from './answers.js';
import { startReading, loadSdk, setToken, prefetchToken } from './speech.js';
import { speak } from './tts.js';
import { log, isDebug } from './debug.js';
import { reportError, flushReports } from './report.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/* ---------- screens and messages ---------- */

let currentScreen = '';

function show(name) {
  currentScreen = name;
  document.querySelectorAll('[data-screen]').forEach((s) => { s.hidden = s.dataset.screen !== name; });
  window.scrollTo(0, 0);
  log('ui', 'screen', name);
}

function loading(text) {
  $('loading-text').textContent = text;
  show('loading');
}

const MESSAGES = {
  unauthorized: 'הקישור לא תקין. כדאי לבקש מההורה את הקישור הנכון.',
  inactive: 'הקריאה כבויה כרגע.',
  not_configured: 'האפליקציה עוד לא מחוברת לשרת.',
  network: 'אין חיבור לאינטרנט. בודקים את החיבור ומנסים שוב.',
  timeout: 'השרת לא ענה בזמן. מנסים שוב.',
  locked: 'הקריאה כבר התחילה, אי אפשר להחליף סיפור.',
  no_regen_left: 'נגמרו ההחלפות להיום. נקרא את הסיפור הזה!',
  gemini_error: 'לא הצלחנו לכתוב סיפור כרגע. מנסים שוב בעוד רגע.',
  gemini_busy: 'כותב הסיפורים עמוס כרגע. מחכים דקה ומנסים שוב.',
  bad_story: 'הסיפור יצא לא טוב. מנסים שוב.',
  topic_blocked: 'על הנושא הזה כותב הסיפורים לא הסכים לכתוב. אפשר לכתוב אותו במילים אחרות או לבחור נושא אחר.',
  speech_token_error: 'בדיקת הקריאה לא זמינה כרגע.',
  speech_sdk_unavailable: 'רכיב זיהוי הדיבור לא נטען. בודקים את החיבור ומנסים שוב.',
  mic: 'צריך לאשר גישה למיקרופון. לוחצים על המנעול ליד הכתובת, מאשרים מיקרופון ומנסים שוב.',
  rate_limited: 'יותר מדי בקשות. מחכים דקה ומנסים שוב.',
  server_html: 'השרת של גוגל החזיר שגיאה. מנסים שוב.',
  wrong_answer: 'השרת של גוגל החזיר תשובה לא נכונה. מנסים שוב.',
  busy: 'השרת עסוק. מנסים שוב.'
};

function errorText(e) {
  const code = e instanceof ApiError ? e.code : (e && e.message) || 'unknown';
  if (/permission|notallowed|microphone/i.test(String(e && e.message))) return MESSAGES.mic;
  return MESSAGES[code] || ('משהו השתבש. מנסים שוב. (' + code + ')');
}

/** where: what we were doing. Every error screen is logged in full and reported to the sheet. */
function showError(e, retry, where = '') {
  log('ui', `error in ${where || '?'}: ${e && (e.code || e.name)}`, String(e && e.message));
  reportError(where || 'unknown', e, currentScreen);
  $('error-text').textContent = errorText(e);
  $('error-retry').onclick = retry || (() => location.reload());
  show('error');
}

// The server says the phone is out of step (e.g. a reading was saved but its answer got lost):
// not an error for the child, just ask the server where we are and continue from there.
const OUT_OF_STEP = new Set(['page_not_allowed', 'page_not_started', 'too_early', 'no_story']);

function resync(e, where) {
  log('ui', `out of step in ${where} (${e.code}), asking the server where we are`);
  reportError(where + ' (resync)', e, currentScreen);
  return boot();
}

/* ---------- header: name, progress, time left ---------- */

let timerHandle = null;

function updateHeader() {
  const s = state.session;
  $('hello').textContent = state.child ? `שלום ${state.child.name}!` : '';
  $('progress').textContent = s && s.locked && !s.finished ? `עמוד ${state.page + 1} מתוך ${pageCount()}` : '';
  clearInterval(timerHandle);
  $('timer').textContent = '';
  if (s && s.startedAt && !s.finished) {
    const tick = () => {
      const left = Math.max(0, s.startedAt + s.windowMinutes * 60000 - serverNow());
      $('timer').textContent = `⏱ ${Math.floor(left / 60000)}:${String(Math.floor(left / 1000) % 60).padStart(2, '0')}`;
      $('timer').classList.toggle('low', left < 5 * 60000);
    };
    tick();
    timerHandle = setInterval(tick, 1000);
  }
}

/* ---------- start ---------- */

async function boot() {
  $('version').textContent = 'v' + VERSION;
  if (!hasCode()) return showError(new ApiError('unauthorized'));
  loading('טוענים…');
  try {
    // Readings and answers from last time that never reached the server go first.
    if (outboxSize()) {
      log('ui', `outbox: ${outboxSize()} calls from last time`);
      await sendOutbox((done, total) => loading(`שומרים את מה שנקרא בפעם הקודמת… (${done + 1} מתוך ${total})`));
    }
    const data = await call('init');
    state.child = data.child;
    state.extraAfterAny = !!data.extraAfterAny;
    $('version').textContent = `v${VERSION} · שרת ${data.version}`;
    if (data.session && data.session.finished) {
      state.mainResult = data.session.result;
      if (data.extraSession && data.extraSession.story) {
        state.extra = true;
        state.session = data.extraSession;
      } else {
        state.session = data.session;
      }
    } else {
      state.session = data.session;
    }
    loadSdk().catch(() => { /* reported when reading starts */ });
    flushReports();
    route();
  } catch (e) {
    showError(e, boot, 'init');
  }
}

/** Goes to wherever the session says we are. */
function route() {
  updateHeader();
  const step = nextStep();
  log('ui', 'route', step);
  switch (step.kind) {
    case 'topic': return topicScreen();
    case 'preview': return previewScreen();
    case 'prep': return prepScreen(step.page);
    case 'question': return questionScreen(step.page);
    case 'final': return finalScreen(step.index);
    case 'finish': return finish();
    case 'summary': return summaryScreen(state.session.result, false);
  }
}

/* ---------- topic and preview ---------- */

function topicScreen() {
  const c = state.child;
  $('topic-title').textContent = state.extra ? 'על מה הסיפור הנוסף?' : 'על מה הסיפור היום?';
  const input = $('topic');
  input.value = state.lastTopic || '';
  $('suggestions').innerHTML = c.suggestions.map((s) =>
    `<button type="button" class="chip" lang="en">${esc(s)}</button>`).join('');
  $('suggestions').onclick = (e) => {
    const b = e.target.closest('.chip');
    if (b) { input.value = b.textContent; input.focus(); }
  };
  const left = state.session && state.session.story ? state.session.regenLeft : null;
  $('regen-info').textContent = left === null ? '' : `אפשר להחליף סיפור עוד ${left} פעמים.`;
  $('make-story').onclick = () => makeStory(input.value.trim());
  input.onkeydown = (e) => { if (e.key === 'Enter') makeStory(input.value.trim()); };
  show('topic');
}

async function makeStory(topic) {
  if (!topic) { $('topic').focus(); return; }
  state.lastTopic = topic;
  loading('כותבים בשבילך סיפור חדש… זה לוקח בערך חצי דקה');
  try {
    const sess = await call('newStory', { topic, extra: state.extra });
    state.session = sess && sess.story ? sess : await recoverSession();
    previewScreen();
  } catch (e) {
    // The story may have been written and saved even though its answer got lost on the way.
    if (e.code === 'wrong_answer' || e.code === 'timeout' || e.code === 'server_html') {
      try {
        state.session = await recoverSession();
        return previewScreen();
      } catch { /* no story was saved: show the error */ }
    }
    if (e.code === 'topic_blocked') {
      reportError('newStory', e, 'topic');
      topicScreen();
      $('regen-info').textContent = errorText(e);
      return;
    }
    if (e.code === 'no_regen_left' || e.code === 'locked') {
      alert(errorText(e));
      return boot();
    }
    showError(e, () => makeStory(topic), 'newStory');
  }
}

/**
 * A story request can come back without a story (a long request cut off on the way).
 * The story may still have been saved, so ask the server where we stand.
 */
async function recoverSession() {
  log('ui', 'story answer without a story, checking the server');
  const data = await call('init');
  const sess = state.extra ? data.extraSession : data.session;
  if (sess && sess.story) return sess;
  throw new ApiError('bad_story');
}

function previewScreen() {
  updateHeader();
  const st = story();
  $('story-title').textContent = st.title;
  const first = st.pages[0].text.split(/\s+/).slice(0, 45).join(' ');
  $('excerpt').textContent = first + '…';
  $('preview-info').textContent = `${st.pages.length} עמודים, ${st.wordCount} מילים.` +
    (state.session.regenLeft > 0 ? ` אפשר להחליף סיפור עוד ${state.session.regenLeft} פעמים.` : '');
  $('other-story').hidden = state.session.regenLeft <= 0;
  $('other-story').onclick = topicScreen;
  $('start-reading').onclick = () => prepScreen(0);
  loadGlossary(state.session); // meanings of every word, ready before she reads
  show('preview');
}

/* ---------- one page: prepare, read, result ---------- */

function prepScreen(i) {
  state.page = i;
  hideMeaning();
  loadGlossary(state.session); // (no-op when already here or on its way)
  updateHeader();
  const st = story();
  $('prep-label').textContent = `עמוד ${i + 1} מתוך ${st.pages.length}`;
  renderPrep($('prep-words'), st.pages[i].hardWords, state.child.lang, st.pages[i].hardWordsHe || []);
  prefetchToken(); // so the microphone does not wait for the server when she presses "start"

  $('go-read').onclick = () => beginPage(i);
  show('prep');
}

/**
 * "Start reading": the server is told (startPage) and the microphone is started at the
 * same time. The page opens as soon as the microphone listens; the server's answer is
 * awaited only before the reading is saved. Google can take 10+ seconds to answer, and
 * the child should not wait for that.
 */
async function beginPage(i) {
  const t0 = performance.now();
  const started = call('startPage', { page: i, extra: state.extra }).then((r) => {
    log('ui', `server started the page ${Math.round(performance.now() - t0)}ms after the press`);
    if (!r.expired) {
      setToken(r.speech);
      state.session.locked = true;
      state.session.startedAt = r.startedAt;
      updateHeader();
    }
    return r;
  });
  started.catch(() => { /* handled in readingScreen */ });
  await readingScreen(i, t0, started);
}

async function readingScreen(i, t0, started) {
  updateHeader();
  const st = story();
  const text = st.pages[i].text;
  const ref = tokenize(text);
  const spans = renderPage($('page-text'), text);
  // Hints have no limit: the setting only turns them on (any number above 0) or off (0).
  // A word heard and then said well is no error.
  const hintsOn = state.child.hintsPerPage > 0;
  state.hinted = new Set();
  const updateHints = () => {
    $('hint-info').textContent = hintsOn
      ? 'נתקעים על מילה? לוחצים עליה כדי לשמוע אותה, ואז קוראים אותה בקול בעצמך'
      : '';
  };
  updateHints();
  $('mic-state').textContent = 'רגע… מכינים את המיקרופון';
  $('mic-state').className = 'mic';
  $('done-reading').textContent = 'סיימתי';
  $('done-reading').disabled = true;
  $('resume-reading').hidden = true;
  $('mic-state').hidden = false;
  $('ready-banner').textContent = 'עכשיו אפשר להתחיל לקרוא! 🎤';
  $('page-text').classList.add('waiting');
  $('ready-banner').hidden = true;
  show('reading');

  let position = 0;
  let autoStop = null;
  let finished = false;
  let safety = null;

  onWordTap($('page-text'), (idx, word) => {
    if (!hintsOn || finished) return;
    if (!state.hinted.has(idx)) {
      state.hinted.add(idx);
      markHint(spans, idx);
      updateHints();
    }
    speak(word, state.child.lang);
    showMeaning(spans[idx], i, word);
  });

  let session = null;
  let listenedAt = 0;
  let interrupted = false; // Microsoft stopped listening: nothing of this reading counts
  let paused = false;      // listening paused after a silence, until she taps "continue"
  let pausedAt = 0;
  let pausedMs = 0;
  const listeningMs = () => performance.now() - listenedAt - pausedMs - (paused ? performance.now() - pausedAt : 0);
  const showPaused = (on) => {
    $('resume-reading').hidden = !on;
    $('mic-state').hidden = on;
    $('ready-banner').textContent = on ? 'עצרנו להקשיב כי היה שקט. לוחצים "להמשיך לקרוא" וממשיכים מאותה מילה.' : 'עכשיו אפשר להתחיל לקרוא! 🎤';
    $('ready-banner').hidden = !on;
  };

  // Microsoft stopped listening in the middle (connection, quota): this reading is not
  // counted and not sent. She reads the page again, without losing her second try.
  const interrupt = (details) => {
    reportError('reading: speech stopped', new Error(String(details)), 'reading');
    if (finished) return;
    finished = true;
    interrupted = true;
    clearTimeout(safety);
    clearTimeout(autoStop);
    if (session) session.stop();
    showPaused(false);
    $('ready-banner').hidden = true;
    $('mic-state').textContent = 'ההקשבה נקטעה, והקריאה הזו לא נספרת. לוחצים "לקרוא שוב"';
    $('mic-state').className = 'mic';
    $('done-reading').textContent = 'לקרוא שוב';
    $('done-reading').disabled = false;
    $('done-reading').onclick = () => beginPage(i);
  };

  // Nothing said for a while: stop listening (Microsoft bills by the time it listens).
  const pauseListening = () => {
    if (finished || paused || !session) return;
    paused = true;
    pausedAt = performance.now();
    clearTimeout(safety);
    session.pause();
    showPaused(true);
  };
  const resumeListening = async () => {
    if (finished || !paused) return;
    $('resume-reading').disabled = true;
    try {
      await session.resume();
    } catch (e) {
      $('resume-reading').disabled = false;
      return interrupt(e && e.message);
    } finally {
      $('resume-reading').disabled = false;
    }
    if (finished) return;
    pausedMs += performance.now() - pausedAt;
    paused = false;
    showPaused(false);
    safety = setTimeout(() => finishPage(), Math.max(0, MAX_PAGE_MS - listeningMs()));
    $('mic-state').textContent = 'מקשיבים… קוראים בקול';
    $('mic-state').className = 'mic on';
  };
  $('resume-reading').onclick = resumeListening;
  // The server refused or could not start the page: stop listening and deal with it.
  let aborted = false;
  const abort = async (e, r) => {
    if (finished || aborted) return;
    aborted = true;
    finished = true;
    clearTimeout(safety);
    clearTimeout(autoStop);
    if (session) await session.stop();
    if (r && r.expired) return expiredScreen(r.session);
    if (OUT_OF_STEP.has(e.code)) return resync(e, 'startPage');
    return showError(e, boot, 'startPage');
  };
  started.then((r) => { if (r.expired) abort(null, r); }, (e) => abort(e));

  try {
    session = await startReading({
      referenceText: ref.join(' '),
      lang: state.child.lang,
      onProgress: (heard) => {
        position = followPosition(ref, heard);
        setPosition(spans, position);
        if (position >= ref.length) {
          clearTimeout(autoStop);
          autoStop = setTimeout(() => finishPage(), AUTO_STOP_AFTER_LAST_WORD_MS);
        }
      },
      onProblem: interrupt,
      onSilence: pauseListening,
      silenceMs: SILENCE_PAUSE_MS
    });
  } catch (e) {
    clearTimeout(safety);
    if (aborted) return;
    finished = true;
    return showError(e, () => beginPage(i), 'reading: microphone');
  }
  if (aborted || interrupted) { session.stop(); return; }
  listenedAt = performance.now();
  log('speech', `listening ${Math.round(listenedAt - t0)}ms after "start reading" was pressed`);
  // Only now is anything heard: tell the child clearly that she can start.
  safety = setTimeout(() => finishPage(), MAX_PAGE_MS);
  $('page-text').classList.remove('waiting');
  $('ready-banner').hidden = false;
  setTimeout(() => { $('ready-banner').hidden = true; }, 2500);
  setPosition(spans, 0);
  $('mic-state').textContent = 'מקשיבים… קוראים בקול';
  $('mic-state').className = 'mic on';
  $('done-reading').disabled = false;
  $('done-reading').onclick = () => finishPage();

  async function finishPage() {
    if (finished) return;
    finished = true;
    clearTimeout(safety);
    clearTimeout(autoStop);
    const durSec = Math.round(listeningMs() / 100) / 10; // time paused after a silence is not reading time
    showPaused(false);
    $('ready-banner').hidden = true;
    $('mic-state').textContent = 'בודקים…';
    $('mic-state').className = 'mic';
    $('done-reading').disabled = true;
    const heard = await session.stop();
    const { statuses, insertions, said, extraWords } = alignPage(ref, heard, state.hinted, state.child.pronThreshold ?? undefined);
    log('score', 'aligned', { heard: heard.length, insertions, said, extraWords, statuses: statuses.join(',') });
    // The phone counts exactly like the server (same rules, tested), so the result and the
    // buttons are there at once; the reading is saved in the background, in order, with retries.
    const p = state.session.pages[i];
    const attemptsBefore = p.attempts;
    const local = summarize(statuses, insertions);
    const localBelow = pageBelow(local, state.child, story().wordCount);
    const errWords = statuses.map((t, k) => ({ w: ref[k], t })).filter((e) => e.t !== 'ok');
    const shown = { attempt: local, errWords, below: localBelow, canRetry: localBelow && attemptsBefore + 1 < 2 };
    p.attempts = attemptsBefore + 1;
    if (!p.best || local.acc > p.best.acc) p.best = local;
    resultScreen(i, shown, statuses, said, extraWords);
    resultActions(i, shown);

    // One id per reading: if the answer is lost on the way, sending again does not count twice.
    const attemptId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const payload = { page: i, extra: state.extra, words: statuses, insertions, said, extraWords, attemptId, durSec };
    const submit = async () => {
      // Sent at once (it waits in line behind the page's start, and is kept on the phone until
      // the server has it). If that start never reached the server, start the page again first.
      try {
        return await call('submitPage', payload);
      } catch (e) {
        if (e.code !== 'page_not_started') throw e;
        const s0 = await call('startPage', { page: i, extra: state.extra });
        if (s0.expired) return s0;
        return call('submitPage', payload);
      }
    };
    const save = async () => {
      resultSaving('saving');
      try {
        const res = await inBackground('submitPage', submit);
        if (res.expired) return expiredScreen(res.session);
        p.best = res.best;
        if (res.attempt.acc !== local.acc) log('score', 'server and phone differ', { server: res.attempt, phone: local });
        resultSaving('saved');
      } catch (e) {
        if (OUT_OF_STEP.has(e.code)) return resync(e, 'submitPage');
        resultSaving('failed', save); // resends this same reading, it does not start the page over
      }
    };
    save();
  }
}

/** The page result, shown before the server has answered. */
function resultScreen(i, res, statuses, said = {}, extraWords = []) {
  const st = story();
  const a = res.attempt;
  // No score or counts after a page (they discouraged her): those wait for the summary.
  // The marked words and the second try stay.
  $('result-score').hidden = true;
  $('result-kinds').hidden = true;
  $('result-line').textContent = (res.below ? 'העמוד הזה היה מאתגר. אפשר לתרגל את המילים המסומנות.' : 'כל הכבוד!') +
    (res.canRetry ? ' אפשר לקרוא אותו שוב פעם אחת.' : '');
  // Extra words are not in the text, so they cannot be coloured there: list what was heard.
  $('result-extra').hidden = !extraWords.length;
  $('result-extra').innerHTML = extraWords.length
    ? 'מילים נוספות ששמענו: <span lang="en" dir="ltr">' + esc(extraWords.join(', ')) + '</span>'
    : '';
  const spans = renderPage($('result-text'), st.pages[i].text);
  showStatuses(spans, statuses, said);
  $('result-text').onclick = (e) => {
    const w = e.target.closest('.w');
    if (!w) return;
    speak(w.textContent, state.child.lang);
    showMeaning(w, i, w.textContent);
  };
  // At the bottom: the words she tapped to hear while reading, to hear again, with their meaning.
  const pageWords = tokenize(st.pages[i].text);
  const heardWords = [...state.hinted].sort((a, b) => a - b).map((k) => pageWords[k]).filter(Boolean);
  const refreshMeanings = renderHeardWords($('practice'), heardWords, state.child.lang, (w) => meaningOf(i, w));
  afterGlossary(refreshMeanings);
  $('retry-box').hidden = !res.canRetry;
  $('retry-btn').disabled = true;
  $('after-result').disabled = true;
  show('result');
}

/** "2 דילוגים · 1 מילה אחרת · 3 הגייה": which kinds of errors, so a skip is never a mystery. */
function errorKinds(a) {
  return [
    [a.om, 'דילוג', 'דילוגים'],
    [a.sub, 'מילה אחרת', 'מילים אחרות'],
    [a.mis, 'הגייה', 'הגייה'],
    [a.ins, 'מילה נוספת', 'מילים נוספות'],
    [a.hint, 'רמז', 'רמזים']
  ].filter(([n]) => n > 0).map(([n, one, many]) => `${n} ${n === 1 ? one : many}`).join(' · ');
}

/** Once the server confirmed: the buttons follow its decision. */
function resultActions(i, res) {
  $('retry-box').hidden = !res.canRetry;
  $('retry-btn').disabled = false;
  $('after-result').disabled = false;
  $('retry-btn').onclick = () => beginPage(i);
  $('after-result').onclick = () => {
    if (state.session.questions) questionScreen(i);
    else nextAfterPage(i);
  };
}

function resultSaving(stateName, retry) {
  const el = $('save-state');
  if (currentScreen !== 'result' && stateName !== 'failed') return;
  el.className = 'save-state ' + stateName;
  el.textContent = { saving: '', saved: '', failed: 'השמירה לא הצליחה. ' }[stateName];
  if (stateName === 'failed') {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'linkish';
    b.textContent = 'לנסות שוב';
    b.onclick = retry;
    el.appendChild(b);
  }
}

function nextAfterPage(i) {
  if (i + 1 < pageCount()) prepScreen(i + 1);
  else if (state.session.questions) finalScreen(0);
  else finish();
}

/* ---------- questions ---------- */

async function questionScreen(i) {
  state.page = i;
  updateHeader();
  $('q-label').textContent = `שאלה על עמוד ${i + 1}`;
  show('question');
  const q = story().pages[i].question;
  await askQuestion($('q-box'), q, async (choice) => {
    const r = await answerNow({ kind: 'page', page: i, choice, extra: state.extra }, 'p' + i, q);
    state.session.pages[i].answered = { choice: r.choice, correct: r.correct };
    return r;
  });
  nextAfterPage(i);
}

/**
 * Saving in the background: up to 3 tries, 3 seconds apart; every failure is reported.
 * finish() waits for whatever is still on its way.
 */
const pendingSaves = new Set();

function inBackground(what, send) {
  const p = (async () => {
    for (let k = 1; ; k++) {
      try {
        return await send();
      } catch (e) {
        log('save', `${what} failed (try ${k})`, String(e && (e.code || e.message)));
        // The story was summed up meanwhile (the answer went along with it): nothing left to do.
        if (e.code === 'finished' || (state.session && state.session.finished)) throw e;
        reportError(what, e, currentScreen);
        if (OUT_OF_STEP.has(e.code) || k >= 3) throw e;
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  })();
  pendingSaves.add(p);
  p.catch(() => {}).finally(() => pendingSaves.delete(p));
  return p;
}

/**
 * The answer is checked on the phone at once (answer key in the story) and saved on the
 * server in the background. Without a key (older server) it waits as before.
 */

function answerNow(payload, qref, q) {
  const local = checkAnswer(state.session.id, qref, q, payload.choice);
  const saving = saveAnswer(payload);
  if (!local) return saving;
  log('quiz', 'checked on the phone', { qref, ...local });
  saving.then((r) => {
    if (r.correct !== local.correct) log('quiz', 'server and phone differ', { server: r, phone: local });
  }).catch(() => { /* reported in saveAnswer; finish() checks again */ });
  return Promise.resolve(local);
}

function saveAnswer(payload) {
  return inBackground('answer', () => call('answer', payload));
}

async function finalScreen(f) {
  updateHeader();
  $('q-label').textContent = `שאלה ${f + 1} מתוך 3 על כל הסיפור`;
  show('question');
  const q = story().finalQuestions[f];
  await askQuestion($('q-box'), q, async (choice) => {
    const r = await answerNow({ kind: 'final', index: f, choice, extra: state.extra }, 'f' + f, q);
    state.session.finalAnswers[f] = { choice: r.choice, correct: r.correct };
    return r;
  });
  if (f + 1 < 3) finalScreen(f + 1);
  else finish();
}

/* ---------- end of story ---------- */

async function finish() {
  loading('מסכמים…');
  // No waiting for background saves: requests go out in order, so readings still on their
  // way reach the server first; and every answer goes along with this request, so one whose
  // own save was lost is not asked again.
  const s = state.session;
  const answers = {
    pages: s.pages.map((p) => (p.answered ? p.answered.choice : null)),
    final: s.finalAnswers.map((a) => (a ? a.choice : null))
  };
  try {
    const r = await call('finish', { extra: state.extra, answers });
    state.session.finished = true;
    state.session.result = r.result;
    if (!state.extra) state.mainResult = r.result;
    clearInterval(timerHandle);
    summaryScreen(r.result, r.extraAllowed);
  } catch (e) {
    if (e.code === 'finished') {
      // An earlier try did finish (its answer was lost on the way): show what the server has.
      const data = await call('init').catch(() => null);
      const sess = data && (state.extra ? data.extraSession : data.session);
      if (sess && sess.result) { state.session = sess; return summaryScreen(sess.result, state.child.extraAllowed && (state.extraAfterAny || (!state.extra && sess.result.passed))); }
    }
    // An answer that never reached the server: back to where the server is (it asks again).
    if (OUT_OF_STEP.has(e.code)) return resync(e, 'finish');
    showError(e, finish, 'finish');
  }
}

function summaryScreen(r, extraAllowed) {
  updateHeader();
  const extraDone = state.extra;
  if (!r) {
    // Should not happen; if it does, show the end without numbers rather than an error, and report it.
    reportError('summary without a result', new Error('session ' + (state.session && state.session.id)), 'summary');
    r = { passed: true, quizTotal: 0, noNumbers: true };
  }
  $('summary-title').textContent = extraDone
    ? 'סיימת עוד סיפור! 🌟'
    : (r.passed ? 'עברת! כל הכבוד 🎉' : 'הפעם זה לא הספיק');
  const lines = r.noNumbers ? [] : [
    `דיוק: ${r.acc}% (${r.errors} טעויות מתוך ${r.words} מילים)`,
    r.quizTotal ? `שאלות: ${r.quizCorrect} מתוך ${r.quizTotal} נכונות` : '',
    `זמן קריאה: ${r.readMinutes} דקות`,
    !extraDone && !r.passed ? 'מחר יש סיפור חדש ועוד הזדמנות.' : '',
    !extraDone && r.passed ? 'ההורה קיבל הודעה.' : ''
  ].filter(Boolean);
  $('summary-body').innerHTML = lines.map((l) => `<p>${esc(l)}</p>`).join('');
  // The new server offers another story after any result; the old one only after a pass.
  const canExtra = state.child.extraAllowed && state.mainResult && (state.mainResult.passed || state.extraAfterAny);
  $('extra-btn').hidden = !(extraAllowed || canExtra);
  $('extra-btn').onclick = () => {
    state.extra = true;
    state.session = null;
    state.lastTopic = '';
    topicScreen();
  };
  show('summary');
}

function expiredScreen(sess) {
  state.session = sess;
  clearInterval(timerHandle);
  $('expired-btn').onclick = route;
  show('expired');
}

/* ---------- go ---------- */

if (isDebug()) document.body.classList.add('debug');
// Nothing that goes wrong is silent: script errors are logged and reported too.
window.addEventListener('error', (e) => {
  log('error', e.message, `${e.filename}:${e.lineno}`);
  reportError('script error', new Error(`${e.message} at ${e.filename}:${e.lineno}`), currentScreen);
});
window.addEventListener('unhandledrejection', (e) => {
  log('error', 'promise', String(e.reason?.stack || e.reason));
  reportError('unhandled promise', e.reason instanceof Error ? e.reason : new Error(String(e.reason)), currentScreen);
});
// A phone that locks its screen or loses signal explains many "network" errors.
document.addEventListener('visibilitychange', () => log('app', 'page ' + document.visibilityState));
window.addEventListener('online', () => log('app', 'online'));
window.addEventListener('offline', () => log('app', 'offline'));
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch((e) => log('app', 'service worker failed', String(e)));
}
boot();
