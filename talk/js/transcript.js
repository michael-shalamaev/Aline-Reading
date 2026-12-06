// transcript.js — shows a kept transcript (only for users with "keepTranscript" on, deleted after
// the days set in the sheet). The link from the sheet's session log carries the session and a
// random key; no user code is needed, and nothing is saved in this browser.

import { VERSION } from './config.js';
import { call, ApiError } from './api.js';

const $ = (id) => document.getElementById(id);
const show = (name) => document.querySelectorAll('[data-screen]').forEach((s) => { s.hidden = s.dataset.screen !== name; });
const TYPE_HE = { DIAGNOSTIC: 'שיחת היכרות', UNIT_STAGE: 'שלב', REFRESH: 'ריענון', REVIEW: 'חזרה', FREE: 'שיחה חופשית' };

async function boot() {
  $('version').textContent = 'v' + VERSION;
  const q = new URLSearchParams(location.search);
  try {
    const { data } = await call('/api/transcript', { s: q.get('s') || '', t: q.get('t') || '' });
    const until = new Date(data.until).toLocaleDateString('he-IL');
    $('meta').textContent = `${data.date} · ${TYPE_HE[data.sessionType] || ''} · יימחק ב־${until}`;
    const ol = $('lines');
    for (const line of data.text.split('\n')) {
      const m = line.match(/^([TS]):\s?(.*)$/);
      const li = document.createElement('li');
      li.className = m ? m[1] : 'T';
      li.textContent = m ? m[2] : line;
      ol.appendChild(li);
    }
    show('show');
  } catch (e) {
    $('error-text').textContent = e instanceof ApiError && e.code === 'not_found'
      ? 'התמלול לא נמצא. ייתכן שעבר הזמן והוא נמחק.'
      : 'משהו השתבש. מנסים שוב.';
    show('error');
  }
}

boot();
