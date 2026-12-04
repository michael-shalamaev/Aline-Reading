// index.js — the Cloudflare entry point of the talk server (aline-talk).
// Like the reading app's server: the page sends POST requests with a text/plain JSON body
// (no pre-flight request), and the code travels in the body, never in the address.
// Only the page's own origin (ALLOWED_ORIGIN) may call it.

import { handle } from './router.js';
import { ensureSchema, cleanup } from './store.js';
import { flushReports } from './reports.js';
import { SERVER_VERSION, clock } from './util.js';

const MAX_BODY_CHARS = 200000;

/** ALLOWED_ORIGIN may list several origins, separated by commas. */
function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function cors(env, origin) {
  const ok = allowedOrigins(env).includes(origin);
  return ok ? {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  } : { Vary: 'Origin' };
}

function json(status, obj, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const headers = cors(env, origin);
    const path = new URL(request.url).pathname;
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    // A plain visit to the server's address: just the version, nothing else.
    if (request.method === 'GET' && (path === '/' || path === '')) {
      return json(200, { ok: true, name: 'aline-talk', v: SERVER_VERSION, t: clock.now() }, headers);
    }
    if (request.method !== 'POST') return json(405, { ok: false, error: { code: 'method', message: 'POST only' } }, headers);
    if (!allowedOrigins(env).includes(origin)) {
      return json(403, { ok: false, error: { code: 'origin', message: 'Origin not allowed' } }, headers);
    }
    const text = await request.text();
    if (text.length > MAX_BODY_CHARS) return json(413, { ok: false, error: { code: 'too_large', message: 'Request too large' } }, headers);
    let req = {};
    try { req = JSON.parse(text || '{}') || {}; } catch { req = {}; }
    const ip = request.headers.get('CF-Connecting-IP') || '';
    const out = await handle(path, req, env, { ip, ctx });
    return json(out.status, out.body, headers);
  },

  /** Every 5 minutes: rows waiting for the sheet, and expired values. */
  async scheduled(event, env) {
    await ensureSchema(env.DB);
    await flushReports(env);
    await cleanup(env.DB, clock.now());
  }
};
