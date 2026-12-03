// users.js — the ONE place that knows where the users and their details come from.
// Milestone 1: the secret TALK_CODES, a JSON list such as
//   [{"code":"...","name":"אלין"},{"code":"...","name":"אבא"}]
// Milestone 2: the settings tab of the talk sheet (not the reading app's sheet: contract §7).
// If the source ever changes (spec ch. 15), only this file changes.

import { fail } from './util.js';

/** All users, as [{ code, name, active }]. */
export function readUsers(env) {
  let list;
  try {
    list = JSON.parse(env.TALK_CODES || '[]');
  } catch {
    fail('config_missing', 'TALK_CODES is not valid JSON', 500);
  }
  if (!Array.isArray(list)) fail('config_missing', 'TALK_CODES must be a list', 500);
  return list
    .filter((u) => u && u.code && u.name)
    .map((u) => ({ code: String(u.code).trim(), name: String(u.name).trim(), active: u.active !== false }));
}

/** The user this code belongs to, or null. */
export function findUser(env, code) {
  const c = String(code || '').trim();
  if (!c) return null;
  return readUsers(env).find((u) => u.code === c) || null;
}

/** What the page may see of a user. The code itself never goes back. */
export function publicUser(u) {
  return { name: u.name };
}
