// gemini.js — the talk app's own calls to Gemini, with its own key (GEMINI_API_KEY of aline-talk,
// in a Google project separate from the reading app's: spec 9.1). Model names change often, so
// they are not written in the code: the list of models this key can use is read from Google
// (kept 6 hours), and the newest fitting one is taken. LIVE_MODEL / TEXT_MODEL override it.

import { fail, clock } from './util.js';
import { kvGet, kvPut } from './store.js';

export const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const MODELS_KEY = 'gemini_models';
const MODELS_TTL_SEC = 6 * 3600;

function needKey(env) {
  if (!env.GEMINI_API_KEY) fail('config_missing', 'GEMINI_API_KEY is not set', 500);
}

/** "gemini-3.1-flash-live" → [3, 1]: the version, for sorting newest first. */
export function versionOf(name) {
  const m = String(name).match(/(\d+)(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] || 0)] : [0, 0];
}

function newestFirst(a, b) {
  const [a1, a2] = versionOf(a.name);
  const [b1, b2] = versionOf(b.name);
  if (a1 !== b1) return b1 - a1;
  if (a2 !== b2) return b2 - a2;
  // Same version: a released model before a preview, then the longer (more specific) name.
  const ap = /preview|exp/.test(a.name) ? 1 : 0;
  const bp = /preview|exp/.test(b.name) ? 1 : 0;
  return ap - bp || a.name.localeCompare(b.name);
}

/** Picks the models from Google's list. Exported for tests. */
export function pickModels(models) {
  const list = models.map((m) => ({ name: String(m.name || '').replace(/^models\//, ''), methods: m.supportedGenerationMethods || [] }));
  const live = list.filter((m) => m.methods.includes('bidiGenerateContent') && /live|native-audio/.test(m.name) && !/tts|image/.test(m.name)).sort(newestFirst);
  const text = list.filter((m) => m.methods.includes('generateContent') && /flash/.test(m.name) && !/live|audio|tts|image|embedding|thinking/.test(m.name));
  const lite = text.filter((m) => /lite/.test(m.name)).sort(newestFirst);
  const flash = text.filter((m) => !/lite/.test(m.name)).sort(newestFirst);
  return { live: live.map((m) => m.name), text: [...lite.slice(0, 1), ...flash.slice(0, 2)].map((m) => m.name) };
}

export async function models(env) {
  const kept = await kvGet(env.DB, MODELS_KEY);
  let picked = kept;
  if (!picked) {
    needKey(env);
    const res = await fetch(GEMINI_BASE + '/models?pageSize=500', { headers: { 'x-goog-api-key': env.GEMINI_API_KEY }, signal: AbortSignal.timeout(15000) });
    if (res.status !== 200) fail('gemini_error', 'List models failed: HTTP ' + res.status + ' ' + (await res.text()).slice(0, 200), 502);
    picked = pickModels((await res.json()).models || []);
    await kvPut(env.DB, MODELS_KEY, picked, MODELS_TTL_SEC);
  }
  return {
    live: env.LIVE_MODEL || picked.live[0] || '',
    text: env.TEXT_MODEL ? [env.TEXT_MODEL, ...picked.text] : picked.text
  };
}

/** One text request with a JSON answer. Throws on failure; the caller decides what to do. */
export async function generateJson(env, model, prompt, schema, timeoutMs = 15000) {
  needKey(env);
  const res = await fetch(`${GEMINI_BASE}/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json', responseSchema: schema, temperature: 0.9 }
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const body = await res.text();
  if (res.status !== 200) fail('gemini_error', `${model}: HTTP ${res.status} ${body.slice(0, 200)}`, 502);
  const json = JSON.parse(body);
  const text = (((json.candidates || [])[0] || {}).content || {}).parts?.map((p) => p.text || '').join('') || '';
  return JSON.parse(text);
}

/**
 * A short-lived token for one live conversation (spec 10.2). The whole setup — model, voice,
 * the teacher's instructions, tools — is locked inside the token, so the page cannot change it.
 * Returns { token, expiresAt }.
 */
export async function liveToken(env, setup, { minutes }) {
  needKey(env);
  const now = clock.now();
  const res = await fetch(`${GEMINI_BASE}/auth_tokens`, {
    method: 'POST',
    headers: { 'x-goog-api-key': env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      uses: 1,
      expireTime: new Date(now + minutes * 60000).toISOString(),
      newSessionExpireTime: new Date(now + 3 * 60000).toISOString(),
      bidiGenerateContentSetup: setup
    }),
    signal: AbortSignal.timeout(15000)
  });
  const body = await res.text();
  if (res.status !== 200) fail('live_unavailable', 'Token failed: HTTP ' + res.status + ' ' + body.slice(0, 200), 502);
  const json = JSON.parse(body);
  if (!json.name) fail('live_unavailable', 'Token answer without a name', 502);
  return { token: json.name, expiresAt: now + minutes * 60000 };
}

/** The address the page connects to with the token. LIVE_API_VERSION can switch v1beta / v1alpha. */
export function liveUrl(env) {
  const v = env.LIVE_API_VERSION || 'v1beta';
  return `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.${v}.GenerativeService.BidiGenerateContentConstrained`;
}
