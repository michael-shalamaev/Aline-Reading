// users.js — the ONE place that knows where the users and their details come from.
// From milestone 2: the settings tab of the talk sheet (settings.js), when BRIDGE_URL is set.
// Until the sheet is set up: the secret TALK_CODES, a JSON list such as
//   [{"code":"...","name":"אלין","nameEn":"Alin"},{"code":"...","name":"אבא","nameEn":"Dad","gender":"m"}]
// When the two apps' sheets are merged in phase 2 (spec v3, ch. 16), only this file changes.

import { fail } from './util.js';
import { readConfig, normalizeUser } from './settings.js';

function fromSecret(env) {
  let list;
  try {
    list = JSON.parse(env.TALK_CODES || '[]');
  } catch {
    fail('config_missing', 'TALK_CODES is not valid JSON', 500);
  }
  if (!Array.isArray(list)) fail('config_missing', 'TALK_CODES must be a list', 500);
  return list.filter((u) => u && u.code && u.name).map(normalizeUser);
}

/** All users, as [{ code, name, nameEn, active, gender, description, level, about, ...settings }]. */
export async function readUsers(env, ctx) {
  if (env.BRIDGE_URL) return (await readConfig(env, ctx)).users.filter((u) => u.code && u.name);
  return fromSecret(env);
}

/** The user this code belongs to, or null. */
export async function findUser(env, code, ctx) {
  const c = String(code || '').trim();
  if (!c) return null;
  return (await readUsers(env, ctx)).find((u) => u.code === c) || null;
}

/** What the page may see of a user. The code itself never goes back. */
export function publicUser(u) {
  return { name: u.name, nameEn: u.nameEn };
}
