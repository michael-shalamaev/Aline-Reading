// auth.js — every request needs a user's code. Two request limits: one per address
// (so codes cannot be guessed quickly) and one per user (so a leaked code costs little).

import { fail, clock } from './util.js';
import { bump } from './store.js';
import { findUser } from './users.js';

const RATE_LIMIT_PER_MINUTE = 30;

function limit(env) {
  return Number(env.RATE_LIMIT_PER_MINUTE) || RATE_LIMIT_PER_MINUTE;
}

async function check(env, key) {
  const minute = Math.floor(clock.now() / 60000);
  const n = await bump(env.DB, 'rl_' + key + '_' + minute, clock.now() + 120000);
  if (n > limit(env)) fail('rate_limited', 'Too many requests', 429);
}

/** For requests without a user code: the per-address limit only. */
export async function limitAddress(env, ip) {
  await check(env, 'ip_' + (ip || 'unknown'));
}

export async function authUser(env, code, ip, ctx) {
  await check(env, 'ip_' + (ip || 'unknown'));
  const user = await findUser(env, code, ctx);
  if (!user) fail('unauthorized', 'Unknown or missing code', 401);
  if (!user.active) fail('inactive', 'This user is not active', 403);
  await check(env, 'user_' + user.code);
  return user;
}
