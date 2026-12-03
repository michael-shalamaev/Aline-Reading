// main.js — the talk page, milestone 1: who is talking, which story, and the passage.
// The live conversation (milestone 3) and the character (milestone 5) come later.
// No service worker here (contract §3).

import { VERSION } from './config.js';
import { readCode, readStory } from './storage.js';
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
  const { source, story } = readStory();
  show('loading');
  try {
    const { data, version } = await call('/api/start', { code, story, storySource: source });
    $('version').textContent = `v${VERSION} · שרת ${version}`;
    $('hello').textContent = `שלום ${data.user.name}!`;
    $('story-line').textContent = source === 'reading'
      ? `ממשיכים את הסיפור: ${story.title}`
      : 'לא הגיע סיפור מהקריאה, אז נשתמש בסיפור לדוגמה.';
    $('story-title').textContent = story.title;
    // The code on this phone decides who is talking; say so when the reading app named someone else.
    $('other-child').hidden = !data.otherChild;
    $('other-child').textContent = data.otherChild
      ? `שימו לב: הסיפור נקרא בתור ${data.otherChild}, אבל השיחה נרשמת בתור ${data.user.name}.`
      : '';
    $('passage-title').textContent = data.passage.title;
    $('passage-text').textContent = data.passage.text;
    $('back').onclick = () => { location.href = '../'; };
    show('session');
  } catch (e) {
    const c = e instanceof ApiError ? e.code : 'unknown';
    showError(c, c === 'unauthorized' || c === 'inactive' ? null : boot);
  }
}

boot();
