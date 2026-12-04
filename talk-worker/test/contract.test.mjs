// contract.test.mjs — the one rule of phase 1 (spec v3, 9.2): the talk app touches nothing
// of the reading app. Checks the talk side; the reading app's own tests stay as they are.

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
    else if (/\.(js|mjs|html|css|gs)$/.test(name)) out.push(rel);
  }
  return out;
}
const TALK_CODE = [...files('talk/'), ...files('talk-worker/src/'), ...files('talk-worker/bridge/')];
const read = (f) => readFileSync(new URL(f, root), 'utf8');

test('a talk change touches only talk/, talk-worker/ and docs/talk/', (t) => {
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

test('browser storage: only talk_ keys, through the named constants', () => {
  const config = read('talk/js/config.js');
  const keys = [...config.matchAll(/_KEY\s*=\s*'([^']+)'/g)].map((m) => m[1]);
  assert.ok(keys.length >= 1);
  for (const k of keys) assert.ok(k.startsWith('talk_'), k);
  for (const f of TALK_CODE) {
    const text = read(f);
    for (const m of text.matchAll(/(?:local|session)Storage\.(?:get|set|remove)Item\(\s*([^,)]+)/g)) {
      assert.match(m[1].trim(), /^[A-Z_]+_KEY$/, `${f}: ${m[1]}`);
    }
  }
});

test('nothing of the reading app is used: no server, sheet, keys, files or links', () => {
  const FORBIDDEN = [
    /aline-reading\.m-shalamaev/i, // its server
    /script\.google\.com/i,        // its bridge / old server
    /AZURE_SPEECH/,                // its keys
    /reading_\w+/,                 // its browser storage
    /talk_handoff/,                // no handoff in phase 1
    /href=["']\.\.\//,             // no links or files up into the reading app
    /location\.href\s*=\s*['"]\.\.\//
  ];
  for (const f of TALK_CODE) {
    const text = read(f);
    for (const re of FORBIDDEN) assert.doesNotMatch(text, re, `${f}: ${re}`);
    assert.doesNotMatch(text, /from\s+'(\.\.\/)+(js|worker|server)\//, `${f} imports a reading app file`);
  }
});

test('the talk page registers no service worker', () => {
  for (const f of files('talk/')) assert.doesNotMatch(read(f), /serviceWorker\s*\.\s*register/, f);
});
