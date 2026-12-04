// storage.js — the user's code. Reads and writes only "talk_" keys (spec v3, 9.2);
// never anything of the reading app.

import { CODE_KEY } from './config.js';

/**
 * The user's code: from the personal link (?k=...) once, then remembered, so the page knows
 * who is talking when it is opened again without the code. Taken out of the address bar once saved.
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
