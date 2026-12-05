// bridge.js — talks to the talk sheet's own Apps Script (talk-worker/bridge/Code.gs): the
// settings and the plan from the sheet, and the mirrored rows into it. Every call carries
// BRIDGE_SECRET. This is the talk app's own bridge, not the reading app's (spec v3, 9.2).

import { AppError } from './util.js';

const BRIDGE_TIMEOUT_MS = 30000;

export async function bridgeCall(env, action, body = {}, timeoutMs = BRIDGE_TIMEOUT_MS) {
  if (!env.BRIDGE_URL || !env.BRIDGE_SECRET) throw new AppError('config_missing', 'BRIDGE_URL / BRIDGE_SECRET not set', 500);
  let res;
  try {
    res = await fetch(env.BRIDGE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ action, secret: env.BRIDGE_SECRET, ...body }),
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    throw new AppError('bridge_down', String(e), 502);
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* Google's own error page */ }
  if (!json) throw new AppError('bridge_down', `HTTP ${res.status}: ${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 200)}`, 502);
  if (!json.ok) {
    const code = json.error && json.error.code === 'unauthorized' ? 'bridge_unauthorized' : 'bridge_error';
    throw new AppError(code, json.error && json.error.message, 502);
  }
  return json.data;
}
