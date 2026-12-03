// glossary.js — the Hebrew meaning of a word the child taps, shown at once in a small bubble
// above it. The meanings of every word of the story are asked for in the background as soon
// as the story is shown, so they are on the phone before she starts reading.

import { call } from './api.js';
import { normWord } from './text.js';
import { log } from './debug.js';

const SHOW_MS = 3000;
let current = { key: '', pages: null, pending: false, failed: false };
let bubble = null;
let hideTimer = null;
let showing = null; // { el, page, word } while the bubble is up
let unsupported = false; // the old server has no glossary: do not ask again

const keyOf = (sess) => (sess && sess.story ? [sess.id, sess.story.title, sess.story.wordCount].join('|') : '');

/** Starts fetching the meanings for this session's story, once (in the background). */
export function loadGlossary(sess) {
  const key = keyOf(sess);
  if (unsupported || !key || (current.key === key && (current.pages || current.pending))) return;
  const mine = { key, pages: null, pending: true, failed: false, done: null };
  current = mine;
  mine.done = call('glossary', { extra: !!sess.extra })
    .then((d) => { mine.pages = (d && d.glossary) || []; log('glossary', 'ready', mine.pages.length + ' pages'); })
    .catch((e) => {
      mine.failed = true;
      if (e && e.code === 'unknown_action') unsupported = true;
      log('glossary', 'failed', (e && e.code) || String(e));
    })
    .finally(() => {
      mine.pending = false;
      if (current === mine && showing) fill();
    });
}

/** Runs fn once the meanings are here (or failed); at once when nothing is on its way. */
export function afterGlossary(fn) {
  if (current.pending && current.done) current.done.then(fn, fn);
  else fn();
}

/** The meaning, null when there is none, undefined while still on its way. */
export function meaningOf(page, word) {
  if (!current.pages) return current.failed ? null : undefined;
  const p = current.pages[page];
  return (p && p[normWord(word)]) || null;
}

export function hideMeaning() {
  clearTimeout(hideTimer);
  showing = null;
  if (bubble) bubble.hidden = true;
}

/** Shows the meaning of a tapped word just above it, without moving the text. */
export function showMeaning(el, page, word) {
  if (!el) return;
  if (!bubble) {
    bubble = document.createElement('div');
    bubble.className = 'gloss';
    bubble.setAttribute('dir', 'rtl');
    bubble.setAttribute('lang', 'he');
    bubble.hidden = true;
    bubble.onclick = hideMeaning;
    document.body.appendChild(bubble);
  }
  showing = { el, page, word };
  if (!fill()) return;
  clearTimeout(hideTimer);
  hideTimer = setTimeout(hideMeaning, SHOW_MS);
}

/** Puts the current word's meaning in the bubble; false when there is nothing to show. */
function fill() {
  const m = meaningOf(showing.page, showing.word);
  if (m === null) { hideMeaning(); return false; }
  bubble.textContent = m === undefined ? '…' : m;
  bubble.hidden = false;
  const r = showing.el.getBoundingClientRect();
  const w = bubble.offsetWidth;
  const h = bubble.offsetHeight;
  const left = Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8);
  const above = r.top - h - 6;
  bubble.style.left = (left + window.scrollX) + 'px';
  bubble.style.top = ((above > 4 ? above : r.bottom + 6) + window.scrollY) + 'px';
  return true;
}
