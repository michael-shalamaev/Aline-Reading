// voices.js — the learner chooses the teacher's name and voice. Each voice can be heard (a few
// seconds of the real live voice); the choice is saved in the user's column of the talk sheet.

import { VERSION } from './config.js';
import { readCode } from './storage.js';
import { call, ApiError } from './api.js';
import { Player } from './audio.js';
import { LiveSession } from './live.js';

const $ = (id) => document.getElementById(id);

function show(name) {
  document.querySelectorAll('[data-screen]').forEach((s) => { s.hidden = s.dataset.screen !== name; });
}

let playing = null;

/** Plays a few seconds of a voice. */
async function hear(code, voice, btn) {
  if (playing) return;
  playing = voice;
  const label = btn.textContent;
  btn.textContent = '🔊 …';
  const player = new Player();
  let live = null;
  try {
    await player.unlock();
    const { data } = await call('/api/voice', { code, voice });
    await new Promise((resolve, reject) => {
      live = new LiveSession(data.live, {
        onAudio: (b64, mime) => player.play(b64, Number((/rate=(\d+)/.exec(mime) || [])[1]) || 24000),
        onTurnComplete: resolve
      });
      live.connect().then(() => live.note('[START]'), reject);
      setTimeout(resolve, 15000);
    });
    await new Promise((r) => { const t = setInterval(() => { if (!player.speaking()) { clearInterval(t); r(); } }, 200); });
  } catch {
    $('voice-msg').textContent = 'לא הצלחנו להשמיע את הקול. מנסים שוב.';
  } finally {
    if (live) live.close();
    player.close();
    btn.textContent = label;
    playing = null;
  }
}

async function boot() {
  $('version').textContent = 'v' + VERSION;
  const code = readCode();
  if (!code) { $('error-text').textContent = 'הקישור לא תקין. כדאי לבקש מההורה את הקישור האישי.'; return show('error'); }
  let prefs;
  try {
    prefs = (await call('/api/prefs', { code, get: true })).data;
  } catch (e) {
    $('error-text').textContent = 'משהו השתבש. מנסים שוב. (' + (e instanceof ApiError ? e.code : 'unknown') + ')';
    return show('error');
  }
  $('teacher-name').value = prefs.teacherName;
  $('save-name').onclick = async () => {
    try {
      await call('/api/prefs', { code, teacherName: $('teacher-name').value });
      $('name-msg').textContent = 'נשמר! ✔';
    } catch (e) {
      $('name-msg').textContent = e.code === 'bad_name' ? 'שם באותיות באנגלית בלבד, 2 עד 30 תווים.' : 'השמירה לא הצליחה. מנסים שוב.';
    }
  };
  const ul = $('voices');
  prefs.voices.forEach((v, i) => {
    const li = document.createElement('li');
    const hearBtn = document.createElement('button');
    hearBtn.type = 'button';
    hearBtn.className = 'secondary';
    hearBtn.textContent = `▶ קול ${i + 1}`;
    hearBtn.onclick = () => hear(code, v, hearBtn);
    const pick = document.createElement('button');
    pick.type = 'button';
    pick.textContent = v === prefs.voice ? 'הקול שלי ✔' : 'זה הקול שלי';
    pick.dataset.voice = v;
    pick.onclick = async () => {
      try {
        await call('/api/prefs', { code, voice: v });
        prefs.voice = v;
        ul.querySelectorAll('button[data-voice]').forEach((b) => { b.textContent = b.dataset.voice === v ? 'הקול שלי ✔' : 'זה הקול שלי'; });
        $('voice-msg').textContent = 'נשמר! מהשיחה הבאה המורה תדבר בקול הזה.';
      } catch {
        $('voice-msg').textContent = 'השמירה לא הצליחה. מנסים שוב.';
      }
    };
    li.append(hearBtn, pick);
    ul.appendChild(li);
  });
  show('pick');
}

boot();
