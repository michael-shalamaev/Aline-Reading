// harness.mjs — runs the talk server (talk-worker/src) in Node, with a real SQLite as D1.

import { makeD1 } from './d1-shim.mjs';
import worker from '../src/index.js';
import { resetSchemaFlag } from '../src/store.js';
import { clock } from '../src/util.js';

export const ORIGIN = 'https://michael-shalamaev.github.io';
export const USERS = [
  { code: 'alin-code-123', name: 'אלין', nameEn: 'Alin' },
  { code: 'abba-code-456', name: 'אבא', gender: 'זכר' },
  { code: 'off-code-789', name: 'כבוי', active: false },
  { code: 'dana-code-321', name: 'דנה', nameEn: 'Dana' },
  // Short times, for the live conversation in the browser test.
  { code: 'kiki-code-111', name: 'קיקי', nameEn: 'Kiki', baseMinutes: 0.1, maxMinutes: 2 },
  { code: 'tali-code-654', name: 'טלי', nameEn: 'Tali', baseMinutes: 5, silenceStopSec: 1, silencePauseSec: 3, silenceCloseMin: 1 }
];

export function makeEnv(over = {}) {
  resetSchemaFlag();
  return {
    DB: makeD1(),
    TALK_CODES: JSON.stringify(USERS),
    ALLOWED_ORIGIN: ORIGIN,
    RATE_LIMIT_PER_MINUTE: '30',
    ...over
  };
}

/** Sends one request the way the page does (text/plain JSON, from the page's origin). */
export async function post(env, path, body, { origin = ORIGIN, ip = '1.2.3.4' } = {}) {
  const headers = { 'Content-Type': 'text/plain;charset=UTF-8', 'CF-Connecting-IP': ip };
  if (origin) headers.Origin = origin;
  const res = await worker.fetch(new Request('https://aline-talk.test' + path, {
    method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body)
  }), env);
  return { status: res.status, headers: res.headers, json: await res.json() };
}

export async function get(env, path, origin = ORIGIN) {
  const res = await worker.fetch(new Request('https://aline-talk.test' + path, { headers: origin ? { Origin: origin } : {} }), env);
  return { status: res.status, headers: res.headers, json: await res.json() };
}

export { worker, clock };
