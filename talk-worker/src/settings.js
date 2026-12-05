// settings.js — the users and the plan, from the talk sheet (through the bridge), kept for
// 10 minutes (spec ch. 11). A request never waits for Google except the very first one ever:
// afterwards the last known settings answer at once and are refreshed in the background.
// If the plan tab is still empty, the default plan is used and written to the sheet.

import { fail, clock } from './util.js';
import { kvGet, kvPut } from './store.js';
import { bridgeCall } from './bridge.js';
import { report } from './reports.js';
import { DEFAULT_PLAN } from './curriculum.js';

export const SETTINGS_CACHE_SEC = 600;
const KEY = 'config';
const KEEP_SEC = 365 * 86400;
const FIRST_TIMEOUT_MS = 20000;

const YES = new Set(['כן', 'yes', 'true', '1', 'TRUE', true, 1]);

/** One user's column, as the server uses it. */
export function normalizeUser(u) {
  const g = String(u.gender || '').trim();
  return {
    ...u,
    code: String(u.code || '').trim(),
    name: String(u.name || '').trim(),
    nameEn: String(u.nameEn || u.name || '').trim(),
    active: u.active === undefined || u.active === '' ? true : YES.has(typeof u.active === 'string' ? u.active.trim() : u.active),
    gender: g === 'זכר' || g === 'm' || g === 'M' ? 'm' : 'f',
    description: String(u.description || '').trim(),
    level: String(u.level || '').trim(),
    about: String(u.about || '').trim(),
    keepTranscript: YES.has(typeof u.keepTranscript === 'string' ? u.keepTranscript.trim() : u.keepTranscript)
  };
}

/** The plan rows from the sheet, cleaned. Empty → the default plan. */
export function normalizePlan(rows) {
  const plan = (rows || [])
    .filter((r) => r && r.id)
    .map((r) => ({
      kind: /^r/i.test(String(r.id)) || r.kind === 'review' || r.kind === 'חזרה' ? 'review' : 'structure',
      id: String(r.id).trim(),
      name: String(r.name || '').trim(),
      example: String(r.example || '').trim(),
      scene: String(r.scene || '').trim(),
      taskA: String(r.taskA || '').trim(),
      taskB: String(r.taskB || '').trim()
    }));
  return plan.length ? plan : null;
}

async function fetchConfig(env, timeoutMs) {
  const data = await bridgeCall(env, 'talkConfig', {}, timeoutMs);
  const plan = normalizePlan(data.plan);
  if (!plan) await report(env, { kind: 'seedPlan', rows: DEFAULT_PLAN });
  const config = { users: (data.users || []).map(normalizeUser), plan: plan || DEFAULT_PLAN, sheetUrl: data.sheetUrl || '' };
  await kvPut(env.DB, KEY, { ...config, fresh: clock.now() + SETTINGS_CACHE_SEC * 1000 }, KEEP_SEC);
  return config;
}

/** { users, plan, sheetUrl }. */
export async function readConfig(env, ctx) {
  const kept = await kvGet(env.DB, KEY);
  if (kept && kept.fresh > clock.now()) return kept;
  if (kept && kept.fresh === 0) {
    // Just changed from here (the voices page): read the sheet now, so the change is used at once.
    try { return await fetchConfig(env, FIRST_TIMEOUT_MS); } catch { /* the kept settings below */ }
  }
  if (kept) {
    // Old but usable: answer with it now, refresh for the next request.
    await kvPut(env.DB, KEY, { ...kept, fresh: clock.now() + 60000 }, KEEP_SEC); // one refresh at a time
    const refresh = fetchConfig(env).catch(() => { /* the last known settings stay */ });
    if (ctx && ctx.waitUntil) ctx.waitUntil(refresh); else await refresh;
    return kept;
  }
  try {
    return await fetchConfig(env, FIRST_TIMEOUT_MS);
  } catch (e) {
    if (e.code === 'bridge_unauthorized' || e.code === 'config_missing') fail('config_missing', 'The bridge to the talk sheet is not set up: ' + e.message, 500);
    fail('settings_unavailable', 'Settings could not be read: ' + e.message, 503);
  }
}

/** After a change written to the sheet: read the settings again on the next request. */
export async function forgetConfig(env) {
  const kept = await kvGet(env.DB, KEY);
  if (kept) await kvPut(env.DB, KEY, { ...kept, fresh: 0 }, KEEP_SEC);
}
