// practice.js — hard words before a page, and the words she asked to hear after it.

import { speak } from './tts.js';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Hard words of the coming page: tap to hear, as many times as wanted. */
export function renderPrep(el, words, lang, meanings = []) {
  if (!words.length) {
    el.innerHTML = '<p class="muted">אין מילים קשות בעמוד הזה. אפשר להתחיל!</p>';
    return;
  }
  // Each word with its Hebrew meaning (when the story has one), to learn it, not only say it.
  el.innerHTML = words.map((w, k) =>
    `<button type="button" class="chip word-chip" data-w="${esc(w)}"><span class="ico">🔊</span>` +
    `<span lang="en" dir="ltr">${esc(w)}</span>` +
    (meanings[k] ? `<span class="meaning" lang="he" dir="rtl">${esc(meanings[k])}</span>` : '') +
    `</button>`
  ).join('');
  el.onclick = (e) => {
    const b = e.target.closest('[data-w]');
    if (b) speak(b.dataset.w, lang);
  };
}

/**
 * After a page: the words she tapped to hear while reading, each with a button to hear it
 * again and its Hebrew meaning. meaning(word) gives the meaning, '' while it is on its way.
 * Returns refresh(), to fill in meanings that arrive later.
 */
export function renderHeardWords(el, words, lang, meaning) {
  const seen = new Set();
  const list = words.filter((w) => {
    const k = w.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (!list.length) {
    el.innerHTML = '';
    return () => {};
  }
  el.innerHTML = '<h3>המילים שביקשת לשמוע</h3><ul class="practice">' + list.map((w, i) =>
    `<li data-i="${i}"><span class="pw" lang="en" dir="ltr">${esc(w)}</span>
      <button type="button" class="icon-btn" data-act="hear" aria-label="שמיעה">🔊</button>
      <span class="meaning" lang="he" dir="rtl"></span></li>`).join('') + '</ul>';
  el.onclick = (e) => {
    const btn = e.target.closest('[data-act="hear"]');
    if (btn) speak(list[Number(btn.closest('li').dataset.i)], lang);
  };
  const refresh = () => {
    el.querySelectorAll('li').forEach((li) => {
      li.querySelector('.meaning').textContent = meaning(list[Number(li.dataset.i)]) || '';
    });
  };
  refresh();
  return refresh;
}
