// contract.test.mjs — the talk side of the contract with the reading app (spec 9.2).
// Checks the talk code only; the reading app's own checks stay in its tests.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const root = new URL('../../', import.meta.url);

function files(dir) {
  const out = [];
  for (const name of readdirSync(new URL(dir, root))) {
    const rel = dir + name;
    if (statSync(new URL(rel, root)).isDirectory()) out.push(...files(rel + '/'));
    else if (/\.(js|mjs|html|css)$/.test(name)) out.push(rel);
  }
  return out;
}
const TALK_CODE = [...files('talk/'), ...files('talk-worker/src/')];
const read = (f) => readFileSync(new URL(f, root), 'utf8');

test('§1: a talk change touches only talk/, talk-worker/ and docs/talk/', (t) => {
  let changed;
  try {
    const base = execFileSync('git', ['merge-base', 'HEAD', 'origin/main'], { cwd: root, encoding: 'utf8' }).trim();
    changed = execFileSync('git', ['diff', '--name-only', base], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
    changed.push(...execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean));
  } catch {
    return t.skip('no git history to compare with');
  }
  const outside = changed.filter((f) => !/^(talk|talk-worker|docs\/talk)\//.test(f));
  assert.deepEqual(outside, [], 'files changed outside the talk folders');
});

test('§3: the talk page registers no service worker', () => {
  for (const f of files('talk/')) assert.doesNotMatch(read(f), /serviceWorker\s*\.\s*register/, f);
});

test('§5: the talk code uses only talk_ keys in browser storage', () => {
  const config = read('talk/js/config.js');
  const keys = [...config.matchAll(/_KEY\s*=\s*'([^']+)'/g)].map((m) => m[1]);
  assert.ok(keys.length >= 2);
  for (const k of keys) assert.ok(k.startsWith('talk_'), k);
  for (const f of TALK_CODE) {
    const text = read(f);
    // Storage is reached only with the named keys, never with a literal of another app.
    for (const m of text.matchAll(/(?:local|session)Storage\.(?:get|set|remove)Item\(\s*([^,)]+)/g)) {
      assert.match(m[1].trim(), /^(CODE_KEY|HANDOFF_KEY|'talk_[\w]+')$/, `${f}: ${m[1]}`);
    }
    assert.doesNotMatch(text, /reading_(code|server|outbox|error_reports)/, f);
  }
});

test('§2: the handoff is read with the agreed fields (title, text, child, ts)', () => {
  const text = read('talk/js/storage.js');
  for (const field of ['title', 'text', 'child', 'ts']) assert.match(text, new RegExp('h\\.' + field + '\\b'), field);
});

test('§7: the talk code does not reach the reading app\'s server, sheet or keys', () => {
  const FORBIDDEN = [/aline-reading\.m-shalamaev/i, /script\.google\.com/i, /AZURE_SPEECH/];
  for (const f of TALK_CODE) {
    const text = read(f);
    for (const re of FORBIDDEN) assert.doesNotMatch(text, re, `${f}: ${re}`);
    assert.doesNotMatch(text, /from\s+'(\.\.\/)+(js|worker|server)\//, `${f} imports a reading app file`);
  }
});
