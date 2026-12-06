// main.js — the talk page: who is talking, what this session is, and its passage (the learner is the hero).
// Then the live conversation with the teacher (talk.js). The character comes in milestone 5.
// The talk app stands alone: nothing here reads or links to the reading app (spec v3, ch. 9).
// No service worker here.

import { VERSION, END_KEY, SPEAKER_KEY } from './config.js';
import { readCode } from './storage.js';
import { call, ApiError } from './api.js';
import { Talk } from './talk.js';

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

const LIVE_OFF = {
  config_missing: 'השיחה עם המורה עוד לא מוגדרת בשרת.',
  no_live_model: 'לא נמצא מודל לשיחה קולית.',
  live_unavailable: 'השיחה עם המורה לא זמינה כרגע. אפשר לנסות שוב בעוד כמה דקות.'
};

const STATUS = {
  talking: '',
  paused: '',
  resuming: 'מתחברים שוב…',
  ending: 'מסכמים…'
};

/** The talk part of the session screen. */
function setupTalk(data, code) {
  const live = data.live || {};
  $('live-off').hidden = !live.error;
  $('live-off').textContent = live.error ? (LIVE_OFF[live.error] || LIVE_OFF.live_unavailable) : '';
  $('start-talk').hidden = !!live.error;
  // Loudspeaker mode, remembered on this phone (see audio.js).
  let speaker = false;
  try { speaker = localStorage.getItem(SPEAKER_KEY) === '1'; } catch { /* no storage */ }
  const showSpeaker = () => {
    $('speaker').textContent = speaker ? '🔊 רמקול: דלוק' : '🔈 רמקול: כבוי';
    $('speaker').setAttribute('aria-pressed', String(speaker));
    $('speaker-note').hidden = !speaker;
  };
  $('speaker').hidden = !!live.error;
  showSpeaker();
  $('speaker').onclick = () => {
    speaker = !speaker;
    try { localStorage.setItem(SPEAKER_KEY, speaker ? '1' : '0'); } catch { /* no storage */ }
    showSpeaker();
  };
  let talk = null;
  let sureToEnd = false;
  const ui = {
    state(st) {
      $('start-talk').hidden = true;
      $('voices-link').hidden = true;
      $('speaker').hidden = true;
      $('speaker-note').hidden = true;
      $('talk-panel').hidden = st === 'paused';
      $('pause-box').hidden = st !== 'paused';
      if (STATUS[st]) $('talk-status').textContent = STATUS[st];
    },
    progress({ active, min, stopped, teacher, user }) {
      $('talk-status').textContent = stopped ? 'השעון עצר. מחכים לך 🙂' : teacher ? 'המורה מדברת…' : user ? 'מקשיבה לך…' : 'תורך לדבר';
      $('bar-fill').style.width = Math.min(100, (active / min) * 100) + '%';
      $('bar-fill').classList.toggle('stopped', stopped);
      $('progress-text').textContent = active >= min
        ? 'עברת את זמן המינימום! אפשר להמשיך עד שהמורה מסיימת.'
        : `${Math.floor(active / 60)} מתוך ${Math.round(min / 60)} דקות שיחה`;
    },
    transcript(lines) {
      const ol = $('transcript');
      ol.textContent = '';
      for (const l of lines.slice(-8)) {
        const li = document.createElement('li');
        li.className = l.who;
        li.textContent = l.text;
        ol.appendChild(li);
      }
      ol.scrollTop = ol.scrollHeight;
    },
    picture(word, emoji) {
      $('word-text').textContent = word;
      $('word-emoji').textContent = emoji;
      $('word-card').hidden = false;
      clearTimeout(ui.pictureTimer);
      ui.pictureTimer = setTimeout(() => { $('word-card').hidden = true; }, 5000);
    },
    done(r) {
      const mins = Math.floor(r.activeSec / 60);
      const enough = r.activeSec >= r.minMinutes * 60;
      $('done-title').textContent = enough ? 'כל הכבוד! 🌟' : 'השיחה הסתיימה';
      $('done-text').textContent = r.reason === 'connection_lost'
        ? 'החיבור נקטע. השיחה הזו לא נספרת, ואפשר לנסות שוב.'
        : `דיברת ${mins} דקות.` + (enough ? '' : ` הפעם זה פחות מ־${r.minMinutes} דקות, אז השלב לא מתקדם.`);
      $('done-again').onclick = () => location.reload();
      show('done');
    }
  };
  $('start-talk').onclick = async () => {
    $('start-talk').disabled = true;
    $('talk-status').textContent = 'מתחברים למורה…';
    $('talk-panel').hidden = false;
    talk = new Talk(data, code, ui, { speaker });
    try {
      await talk.start();
      $('talk-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) {
      const mic = /permission|notallowed|denied/i.test(String(e && (e.name + e.message)));
      $('talk-panel').hidden = true;
      $('live-off').hidden = false;
      $('live-off').textContent = mic
        ? 'צריך לאשר גישה למיקרופון. לוחצים על המנעול ליד הכתובת, מאשרים מיקרופון ומנסים שוב.'
        : 'לא הצלחנו להתחבר למורה. מנסים שוב.';
      $('start-talk').hidden = false;
      $('start-talk').disabled = false;
      $('speaker').hidden = false;
      showSpeaker();
      talk.finished = true;
    }
  };
  $('resume-talk').onclick = () => talk && talk.resume();
  $('end-talk').onclick = () => {
    if (!talk) return;
    const s = talk.clock ? talk.clock.summary(performance.now()) : { activeSec: 0 };
    if (s.activeSec < data.minMinutes * 60 && !sureToEnd) {
      sureToEnd = true;
      $('end-talk').textContent = 'עוד לא עבר זמן המינימום. ללחוץ שוב כדי לסיים';
      setTimeout(() => { sureToEnd = false; $('end-talk').textContent = 'סיימתי'; }, 5000);
      return;
    }
    talk.finish('user_end');
  };
  window.addEventListener('pagehide', () => talk && talk.leave());
}

/** A session end that did not reach the server last time is sent now. */
async function sendPendingEnd() {
  let body = null;
  try { body = JSON.parse(localStorage.getItem(END_KEY) || 'null'); } catch { body = null; }
  if (!body) return;
  try {
    await call('/api/end', body);
    localStorage.removeItem(END_KEY);
  } catch (e) {
    if (e instanceof ApiError && !['network', 'timeout'].includes(e.code)) localStorage.removeItem(END_KEY);
  }
}

async function boot() {
  $('version').textContent = 'v' + VERSION;
  const code = readCode();
  if (!code) return showError('unauthorized');
  await sendPendingEnd();
  show('loading');
  try {
    const { data, version } = await call('/api/start', { code });
    $('version').textContent = `v${VERSION} · שרת ${version}`;
    $('hello').textContent = `שלום ${data.user.name}!`;
    $('passage-title').textContent = data.passage.title;
    renderPassage($('passage-text'), data.passage.text);
    $('session-line').textContent = sessionLine(data);
    setupTalk(data, code);
    show('session');
  } catch (e) {
    const c = e instanceof ApiError ? e.code : 'unknown';
    showError(c, c === 'unauthorized' || c === 'inactive' ? null : boot);
  }
}

boot();
