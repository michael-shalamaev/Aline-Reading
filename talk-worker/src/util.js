// util.js — shared helpers for the talk server (aline-talk).
// This server is separate from the reading app's server: nothing here is shared with worker/.

export const SERVER_VERSION = '0.3.1';
export const TIME_ZONE = 'Asia/Jerusalem';

/** The clock, replaceable in tests. */
export const clock = { now: () => Date.now() };

/** An error the router turns into a clean {ok:false} answer. */
export class AppError extends Error {
  constructor(code, message, status = 400) {
    super(message || code);
    this.code = code;
    this.status = status;
  }
}

export function fail(code, message, status) {
  throw new AppError(code, message, status);
}

/** Today's date in Israel, as yyyy-MM-dd. */
export function todayStr() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date(clock.now())).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

export function newId() {
  return crypto.randomUUID().slice(0, 8);
}

/** A string cut to a maximum length (never undefined). */
export function clip(s, max) {
  return String(s == null ? '' : s).slice(0, max);
}
