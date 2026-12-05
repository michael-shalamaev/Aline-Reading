// main.js — the talk page: who is talking, what this session is, and its passage (the learner is the hero).
// The live conversation (milestone 3) and the character (milestone 5) come later.
// The talk app stands alone: nothing here reads or links to the reading app (spec v3, ch. 9).
// No service worker here.

import { VERSION } from './config.js';
import { readCode } from './storage.js';
import { call, ApiError } from './api.js';

const $ = (id) => document.getElementById(id);

const MESSAGES = {
  unauthorized: 'הקישור לא תקין. כדאי לבקש מההורה את הקישור האישי לשיחה.',
  inactive: 'השיחה עם המורה כבויה כרגע.',
  rate_limited: 'יותר מדי בקשות. מחכים דקה ומנסים שוב.',
  network: 'אין חיבור לאינטרנט. בודקים את החיבור ומנסים שוב.',
  timeout: 'השרת לא ענה בזמן. מנסים שוב.',
  config_missing: 'השרת של השיחה עוד לא מוגדר.',
  origin: 'השרת של השיחה לא מוכן לקבל בקשות מהדף הזה.'
};

function show(name) {
  document.querySelectorAll('[data-screen]').forEach((s) => { s.hidden = s.dataset.screen !== name; });
}

function showError(code, retry) {
  $('error-text').textContent = MESSAGES[code] || `משהו השתבש. מנסים שוב. (${code})`;
  $('error-retry').hidden = !retry;
  $('error-retry').onclick = retry;
  show('error');
}

const TYPE_HE = { DIAGNOSTIC: 'שיחת היכרות', UNIT_STAGE: 'שלב', REFRESH: 'ריענון', REVIEW: 'חזרה', FREE: 'שיחה חופשית' };

/** "שלב 1 · to be (present)": what this session is, in one short line. */
function sessionLine(d) {
  const parts = [d.sessionType === 'UNIT_STAGE' ? `שלב ${d.stage}` : (TYPE_HE[d.sessionType] || '')];
  if (d.structure) parts.push(d.structure.name);
  if (d.warmup) parts.push('עם חימום');
  parts.push(`לפחות ${d.minMinutes} דקות`);
  return parts.filter(Boolean).join(' · ');
}

/** The passage, with [[...]] shown highlighted (stage 1). Text only, never HTML from the server. */
function renderPassage(el, text) {
  el.textContent = '';
  for (const part of String(text).split(/(\[\[[^\]]*\]\])/)) {
    const m = part.match(/^\[\[([^\]]*)\]\]$/);
    if (m) {
      const mark = document.createElement('mark');
      mark.textContent = m[1];
      el.appendChild(mark);
    } else if (part) el.appendChild(document.createTextNode(part));
  }
}

async function boot() {
  $('version').textContent = 'v' + VERSION;
  const code = readCode();
  if (!code) return showError('unauthorized');
  show('loading');
  try {
    const { data, version } = await call('/api/start', { code });
    $('version').textContent = `v${VERSION} · שרת ${version}`;
    $('hello').textContent = `שלום ${data.user.name}!`;
    $('passage-title').textContent = data.passage.title;
    renderPassage($('passage-text'), data.passage.text);
    $('session-line').textContent = sessionLine(data);
    show('session');
  } catch (e) {
    const c = e instanceof ApiError ? e.code : 'unknown';
    showError(c, c === 'unauthorized' || c === 'inactive' ? null : boot);
  }
}

boot();
