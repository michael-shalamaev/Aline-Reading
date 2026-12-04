// main.js — the talk page, milestone 1: who is talking, and a passage where they are the hero.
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
    $('passage-text').textContent = data.passage.text;
    show('session');
  } catch (e) {
    const c = e instanceof ApiError ? e.code : 'unknown';
    showError(c, c === 'unauthorized' || c === 'inactive' ? null : boot);
  }
}

boot();
