// config.js — the talk page's version and its server. Separate from the reading app's js/config.js.

export const VERSION = '0.3.2';
export const SERVER_URL = 'https://aline-talk.m-shalamaev.workers.dev';
export const API_TIMEOUT_MS = 20000;

// Browser storage keys: only "talk_" (spec v3, 9.2).
export const CODE_KEY = 'talk_code';        // localStorage: the user's code
export const END_KEY = 'talk_pending_end'; // localStorage: a session end that did not reach the server
export const SPEAKER_KEY = 'talk_speaker';  // localStorage: '1' = loudspeaker mode (see audio.js)
