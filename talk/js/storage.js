// storage.js — the user's code and the story handed over by the reading app.
// Reads and writes only "talk_" keys (contract §5); never the reading app's keys.

import { CODE_KEY, HANDOFF_KEY } from './config.js';
import { SAMPLE_STORY } from './sample-story.js';

/**
 * The user's code: from the personal link (?k=...) once, then remembered, so the page knows
 * who is talking also when it is opened from the reading app's button (no code in the address).
 * Taken out of the address bar once saved.
 */
export function readCode(win = window) {
  const fromLink = new URLSearchParams(win.location.search).get('k');
  try {
    if (fromLink) {
      win.localStorage.setItem(CODE_KEY, fromLink);
      const url = new URL(win.location.href);
      url.searchParams.delete('k');
      win.history.replaceState(null, '', url.pathname + url.search + url.hash);
    }
    return fromLink || win.localStorage.getItem(CODE_KEY) || '';
  } catch {
    return fromLink || '';
  }
}

/**
 * The story to continue: the one the reading app handed over (title, text, child, ts),
 * or the sample story when there is none or it cannot be read.
 * It stays in sessionStorage, so a reload continues the same story.
 */
export function readStory(win = window) {
  let h = null;
  try {
    h = JSON.parse(win.sessionStorage.getItem(HANDOFF_KEY) || 'null');
  } catch {
    h = null;
  }
  if (h && typeof h === 'object' && typeof h.text === 'string' && h.text.trim()) {
    return {
      source: 'reading',
      story: {
        title: typeof h.title === 'string' ? h.title : '',
        text: h.text,
        child: typeof h.child === 'string' ? h.child : '',
        ts: Number(h.ts) || 0
      }
    };
  }
  return { source: 'sample', story: { ...SAMPLE_STORY } };
}
