// talk.js — one live conversation, from "start" to the end (spec ch. 8, 4.5):
// microphone → teacher, teacher's voice → speaker, the clock of active time and silence,
// the notes to the teacher ([MIN_TIME_REACHED], [WRAP_UP]), pause and resume, her two tools,
// and at the end the report to our server.

import { openMic, Player, toBase64 } from './audio.js';
import { LiveSession } from './live.js';
import { TalkClock } from './timing.js';
import { call } from './api.js';
import { END_KEY } from './config.js';

const TICK_MS = 100;
const ECHO_TAIL_MS = 400;
const REMIND_EVERY = 4; // the teacher's turns between quiet reminders of the key rules
const REMINDER = '[REMINDER - do not answer this] Keep it a real conversation: react to what was said, ' +
  'share a short story or opinion from your own life (Biscuit, baking, your garden), at most every second ' +
  'turn a question, no praise words (great, wonderful, fascinating, amazing), simple words.';
const NUDGE_MS = 8000; // the teacher cannot hear silence: after 8 s without anyone talking, tell her // loudspeaker mode: the microphone opens again a little after the teacher stops
const MAX_TRANSCRIPT = 100000;

export class Talk {
  /** data: the answer of /api/start; code: the user's code; ui: callbacks for the screen. */
  constructor(data, code, ui, { speaker = false } = {}) {
    this.speaker = speaker;
    this.teacherUntil = 0;
    this.d = data;
    this.code = code;
    this.ui = ui;
    this.lines = [];        // transcript: { who: 'T'|'S', text }
    this.lastUserText = 0;
    this.minSent = false;
    this.wrapSent = false;
    this.finished = false;
    this.resuming = false;
    this.lastActivity = 0;  // last time anyone was speaking
    this.nudges = 0;        // [SILENCE n] notes since the learner last spoke
  }

  async start() {
    this.player = new Player();
    await this.player.unlock();
    this.live = new LiveSession(this.d.live, {
      onAudio: (b64, mime) => this.player.play(b64, Number((/rate=(\d+)/.exec(mime) || [])[1]) || 24000),
      onInterrupted: () => this.player.clear(),
      onTeacherText: (t) => this.addLine('T', t),
      onUserText: (t) => { this.lastUserText = performance.now(); this.addLine('S', t); },
      onTool: (fc) => this.tool(fc),
      onTurnComplete: () => {
        this.teacherTurns = (this.teacherTurns || 0) + 1;
        if (this.teacherTurns % REMIND_EVERY === 0) this.live.quietNote(REMINDER);
      },
      onLost: () => this.lost()
    });
    // Closed microphone = silence is sent (not nothing), so the conversation's stream goes on.
    const silent = toBase64(new ArrayBuffer(1280));
    this.mic = await openMic((chunk) => this.live.sendAudio(this.micClosed() ? silent : chunk), { speaker: this.speaker });
    await this.live.connect();
    this.clock = new TalkClock(this.d.silence, performance.now());
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.live.note('[START]');
    this.ui.state('talking');
  }

  /** Loudspeaker mode: no microphone while the teacher speaks (and just after), so she does not hear herself. */
  micClosed() {
    return this.speaker && (this.player.speaking() || performance.now() < this.teacherUntil);
  }

  addLine(who, text) {
    const last = this.lines[this.lines.length - 1];
    if (last && last.who === who) last.text += text; else this.lines.push({ who, text });
    this.ui.transcript(this.lines);
  }

  tick() {
    if (this.finished) return;
    const now = performance.now();
    const teacher = this.player.speaking();
    if (teacher) this.teacherUntil = now + ECHO_TAIL_MS;
    // In loudspeaker mode the microphone hears the teacher too: then only the transcription counts.
    const micSpeaking = this.mic.speaking() && !(this.speaker && now < this.teacherUntil);
    const user = micSpeaking || now - this.lastUserText < 1000;
    if (user) this.nudges = 0;
    if (user || teacher || !this.lastActivity) this.lastActivity = now;
    if (!this.clock.paused && this.nudges < 3 && now - this.lastActivity >= NUDGE_MS) {
      this.nudges += 1;
      this.lastActivity = now;
      this.live.note(`[SILENCE ${this.nudges}]`);
    }
    const ev = this.clock.tick(now, { user, teacher });
    const s = this.clock.summary(now);
    const min = this.d.minMinutes * 60;
    const max = this.d.maxMinutes * 60;
    if (!this.minSent && s.activeSec >= min) { this.minSent = true; this.live.note('[MIN_TIME_REACHED]'); }
    if (!this.wrapSent && s.activeSec >= max - 60) { this.wrapSent = true; this.live.note('[WRAP_UP]'); }
    this.ui.progress({ active: s.activeSec, min, stopped: this.clock.stopped, teacher: this.player.speaking(), user, level: this.player.level() });
    if (s.durationSec >= max + 180) return this.finish('max_time');
    if (ev === 'pause') return this.pause();
    if (ev === 'close') return this.finish('abandoned');
  }

  /** Long silence: close the connection (no paying for silence) and wait for "continue". */
  pause() {
    this.live.close();
    this.mic.mute(true);
    this.player.clear();
    this.ui.state('paused');
  }

  async resume() {
    if (this.resuming) return;
    this.resuming = true;
    this.ui.state('resuming');
    try {
      await this.reconnect();
      this.clock.resume(performance.now());
      this.lastActivity = performance.now();
      this.nudges = 0;
      this.mic.mute(false);
      this.live.note('[RESUMED] The student is back. Welcome her back in one short sentence and continue.');
      this.ui.state('talking');
    } catch {
      this.finish('connection_lost', true);
    } finally {
      this.resuming = false;
    }
  }

  /** Connects again, continuing the same conversation; with a new token if the old one is used up. */
  async reconnect() {
    try {
      await this.live.connect();
    } catch {
      const { data } = await call('/api/token', { code: this.code, sessionId: this.d.sessionId });
      if (!data.live || !data.live.token) throw new Error('no token');
      this.live.live = { ...this.live.live, ...data.live };
      await this.live.connect(data.live.token);
    }
  }

  /** The connection dropped by itself: one try to continue, else the session ends as interrupted. */
  async lost() {
    if (this.finished || this.clock.paused) return;
    this.mic.mute(true);
    this.ui.state('resuming');
    try {
      await this.reconnect();
      this.mic.mute(false);
      this.ui.state('talking');
    } catch {
      this.finish('connection_lost', true);
    }
  }

  tool(fc) {
    if (fc.name === 'show_picture') {
      const a = fc.args || {};
      this.ui.picture(String(a.word || ''), String(a.emoji || ''));
      this.live.toolResponse(fc, 'shown');
      return;
    }
    if (fc.name === 'end_session') {
      if (!this.minSent) {
        this.live.toolResponse(fc, 'Not yet: [MIN_TIME_REACHED] has not come. Keep the conversation going.');
        return;
      }
      this.live.toolResponse(fc, 'ok');
      // Let the goodbye finish playing (at most 8 seconds).
      const t0 = performance.now();
      const wait = setInterval(() => {
        if (!this.player.speaking() || performance.now() - t0 > 8000) { clearInterval(wait); this.finish('teacher_end'); }
      }, 200);
      return;
    }
    this.live.toolResponse(fc, 'unknown tool');
  }

  report(reason, interrupted) {
    const s = this.clock ? this.clock.summary(performance.now()) : { activeSec: 0, silenceSec: 0, durationSec: 0, turns: 0 };
    const transcript = this.lines.map((l) => `${l.who}: ${l.text.trim()}`).join('\n').slice(0, MAX_TRANSCRIPT);
    return { code: this.code, sessionId: this.d.sessionId, ...s, transcript, reason, interrupted: !!interrupted };
  }

  /** The end, for any reason. Sends the report once. */
  async finish(reason, interrupted = false) {
    if (this.finished) return;
    this.finished = true;
    clearInterval(this.timer);
    const body = this.report(reason, interrupted);
    try { this.live && this.live.close(); } catch { /* closed */ }
    try { this.mic && this.mic.stop(); } catch { /* stopped */ }
    try { this.player && this.player.close(); } catch { /* closed */ }
    this.ui.state('ending');
    let result = null;
    try {
      result = (await call('/api/end', body)).data;
    } catch {
      // Kept and sent again next time the page opens.
      try { localStorage.setItem(END_KEY, JSON.stringify(body)); } catch { /* no storage */ }
    }
    this.ui.done({ ...body, result, minMinutes: this.d.minMinutes });
  }

  /** The page is being closed: send what we have without waiting. */
  leave() {
    if (this.finished || !this.clock) return;
    this.finished = true;
    const body = this.report('left', false);
    try { localStorage.setItem(END_KEY, JSON.stringify(body)); } catch { /* no storage */ }
  }
}
