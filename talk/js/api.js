// api.js — calls to the talk server (aline-talk). The code goes in the body, never in the address;
// text/plain, so the browser sends no pre-flight request (same as the reading app does).

import { SERVER_URL, API_TIMEOUT_MS } from './config.js';

export class ApiError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

export async function call(path, body) {
  let res;
  try {
    res = await fetch(SERVER_URL + path, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(API_TIMEOUT_MS)
    });
  } catch (e) {
    throw new ApiError(e && e.name === 'TimeoutError' ? 'timeout' : 'network', String(e && e.message));
  }
  let out;
  try {
    out = await res.json();
  } catch {
    throw new ApiError('bad_answer', 'HTTP ' + res.status);
  }
  if (!out || !out.ok) throw new ApiError((out && out.error && out.error.code) || 'server_error', out && out.error && out.error.message);
  return { data: out.data, version: out.v };
}
