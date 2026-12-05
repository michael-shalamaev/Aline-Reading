// timing.js — active time and silence (spec 4.5), without the browser, so it can be tested.
// "Waiting" is time when neither the learner nor the teacher speaks. It adds up from the learner's
// last words, and only the learner speaking starts it again (the teacher asking again does not).
//   waiting ≤ stopSec   → still active time
//   waiting > stopSec   → the clock stops (silence time)
//   waiting ≥ pauseSec  → "pause": the conversation is paused (and the connection closed)
// While paused nothing counts; after closeMin minutes paused → "close".

export class TalkClock {
  constructor({ stopSec = 20, pauseSec = 60, closeMin = 5 } = {}, now = 0) {
    this.cfg = { stopMs: stopSec * 1000, pauseMs: pauseSec * 1000, closeMs: closeMin * 60000 };
    this.activeMs = 0;
    this.silenceMs = 0;
    this.waitingMs = 0;
    this.turns = 0;
    this.last = now;
    this.started = now;
    this.paused = false;
    this.pausedAt = 0;
    this.userWasSpeaking = false;
  }

  /** Called often (e.g. every 100 ms). Returns 'pause' or 'close' when that happens, else ''. */
  tick(now, { user = false, teacher = false } = {}) {
    const dt = Math.max(0, now - this.last);
    this.last = now;
    if (this.paused) {
      return now - this.pausedAt >= this.cfg.closeMs ? 'close' : '';
    }
    if (user) {
      if (!this.userWasSpeaking) this.turns += 1;
      this.userWasSpeaking = true;
      this.waitingMs = 0;
      this.activeMs += dt;
      return '';
    }
    this.userWasSpeaking = false;
    if (teacher) {
      this.activeMs += dt;
      return '';
    }
    const before = this.waitingMs;
    this.waitingMs += dt;
    // Split this step at the stop line: the part before it is active, the rest is silence.
    const activePart = Math.max(0, Math.min(dt, this.cfg.stopMs - before));
    this.activeMs += activePart;
    this.silenceMs += dt - activePart;
    if (this.waitingMs >= this.cfg.pauseMs) {
      this.paused = true;
      this.pausedAt = now;
      return 'pause';
    }
    return '';
  }

  resume(now) {
    this.paused = false;
    this.waitingMs = 0;
    this.last = now;
  }

  /** True while the clock is stopped because of silence (for the screen). */
  get stopped() {
    return this.paused || this.waitingMs > this.cfg.stopMs;
  }

  summary(now) {
    return {
      activeSec: Math.round(this.activeMs / 1000),
      silenceSec: Math.round(this.silenceMs / 1000),
      durationSec: Math.round((now - this.started) / 1000),
      turns: this.turns
    };
  }
}
