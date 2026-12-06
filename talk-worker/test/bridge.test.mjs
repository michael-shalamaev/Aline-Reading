// bridge.test.mjs — the talk sheet's script (talk-worker/bridge/*.gs), run in Node.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeGas } from './gas.mjs';

const call = (gas, body) => JSON.parse(gas.ctx.doPost({ postData: { contents: JSON.stringify(body) } }).getContent());

function ready() {
  const gas = makeGas();
  gas.ctx.setup();
  return { gas, secret: gas.props.get('BRIDGE_SECRET') };
}

test('setup builds the tabs, two users with codes and links, and the bridge secret', () => {
  const { gas, secret } = ready();
  for (const t of ['הגדרות', 'תוכנית', 'מצב', 'מבנים', 'חזרה במרווחים', 'יומן סשנים', 'יומן טעויות']) assert.ok(gas.sheet(t), t);
  assert.match(secret, /^[A-Za-z0-9]{32}$/);
  assert.ok(gas.logs.some((l) => l.includes(secret)), 'the secret is shown in the run log');
  const s = gas.sheet('הגדרות').getDataRange().getValues();
  const row = (k) => s.find((r) => r[0] === k);
  assert.deepEqual(row('name').slice(2), ['אלין', 'אבא']);
  assert.deepEqual(row('nameEn').slice(2), ['Alin', 'Dad']);
  assert.deepEqual(row('gender').slice(2), ['נקבה', 'זכר']);
  const codes = row('code').slice(2);
  codes.forEach((c) => assert.match(c, /^[A-Za-z0-9]{20}$/));
  assert.notEqual(codes[0], codes[1]);
  assert.equal(row('link')[2], 'https://michael-shalamaev.github.io/Aline-Reading/talk/?k=' + codes[0]);
  assert.equal(row('passPercent')[2], 80);
  assert.equal(row('minContexts')[3], 8);
});

test('setup again changes nothing that was filled in; a new settings row is added for everyone', () => {
  const { gas, secret } = ready();
  const st = gas.sheet('הגדרות');
  const before = st.getDataRange().getValues();
  const passRow = before.findIndex((r) => r[0] === 'passPercent');
  st.getRange(passRow + 1, 3).setValue(85);
  // A row deleted by mistake comes back with its default.
  const capRow = before.findIndex((r) => r[0] === 'capMinutes');
  st.getRange(capRow + 1, 1, 1, 4).clearContent();
  gas.ctx.setup();
  const after = st.getDataRange().getValues();
  assert.equal(gas.props.get('BRIDGE_SECRET'), secret);
  assert.equal(after.find((r) => r[0] === 'passPercent')[2], 85);
  assert.deepEqual(after.find((r) => r[0] === 'code').slice(2), before.find((r) => r[0] === 'code').slice(2));
  assert.deepEqual(after.find((r) => r[0] === 'capMinutes').slice(2), [20, 20]);
});

test('adding a user: a new column with defaults, a code and a link', () => {
  const { gas } = ready();
  gas.ctx.addUser();
  const s = gas.sheet('הגדרות').getDataRange().getValues();
  const col = 4;
  assert.match(String(s.find((r) => r[0] === 'code')[col]), /^[A-Za-z0-9]{20}$/);
  assert.equal(s.find((r) => r[0] === 'baseMinutes')[col], 8);
  // No name yet: not a user the server sees.
  const { gas: g2, secret } = { gas, secret: gas.props.get('BRIDGE_SECRET') };
  assert.equal(call(g2, { secret, action: 'talkConfig' }).data.users.length, 2);
  gas.sheet('הגדרות').getRange(s.findIndex((r) => r[0] === 'name') + 1, col + 1).setValue('דני');
  assert.equal(call(g2, { secret, action: 'talkConfig' }).data.users.length, 3);
});

test('a wrong or missing secret is refused', () => {
  const { gas } = ready();
  assert.equal(call(gas, { action: 'talkConfig' }).error.code, 'unauthorized');
  assert.equal(call(gas, { secret: 'nope', action: 'talkConfig' }).error.code, 'unauthorized');
});

test('talkConfig returns the users by the keys of column A, and the plan', () => {
  const { gas, secret } = ready();
  const d = call(gas, { secret, action: 'talkConfig' }).data;
  assert.equal(d.users[0].name, 'אלין');
  assert.equal(d.users[1].gender, 'זכר');
  assert.equal(d.users[0].maxReviewItems, 3);
  assert.deepEqual(d.plan, []);
  assert.match(d.sheetUrl, /^https:\/\/docs\.google\.com/);
});

test('seedPlan fills the plan tab once; afterwards the sheet is the source', () => {
  const { gas, secret } = ready();
  const rows = [{ kind: 'structure', id: 's01', name: 'to be', example: 'am / is', taskA: 'A', taskB: 'B', scene: 'describe' }, { kind: 'review', id: 'r1', name: 'Review' }];
  call(gas, { secret, action: 'talkReport', items: [{ id: 1, kind: 'seedPlan', rows }] });
  assert.deepEqual(gas.sheet('תוכנית').rows(), [[1, 'מבנה', 's01', 'to be', 'am / is', 'A', 'B', 'describe'], [2, 'חזרה', 'r1', 'Review', '', '', '', '']]);
  call(gas, { secret, action: 'talkReport', items: [{ id: 2, kind: 'seedPlan', rows: [{ id: 'x' }] }] });
  assert.equal(gas.sheet('תוכנית').rows().length, 2);
  assert.equal(call(gas, { secret, action: 'talkConfig' }).data.plan[1].kind, 'חזרה');
});

test('snapshot replaces only that user\'s rows; session and error rows are added; a repeated item is skipped', () => {
  const { gas, secret } = ready();
  const snap = (user, n) => ({ kind: 'snapshot', user, state: [user, 's0' + n, n], structures: [[user, 's01', 'to be', 'בלימוד'], [user, 's02', 'there is', 'טרם התחיל']], review: [[user, 'she is', 'she are', 's01', 1, n]] });
  call(gas, { secret, action: 'talkReport', items: [{ id: 1, ...snap('אלין', 1) }, { id: 2, ...snap('אבא', 1) }] });
  call(gas, { secret, action: 'talkReport', items: [{ id: 3, ...snap('אלין', 2) }] });
  const state = gas.sheet('מצב').rows();
  assert.equal(state.length, 2);
  assert.deepEqual(state.find((r) => r[0] === 'אלין').slice(0, 3), ['אלין', 's02', 2]);
  assert.deepEqual(state.find((r) => r[0] === 'אבא').slice(0, 3), ['אבא', 's01', 1]);
  assert.equal(gas.sheet('מבנים').rows().length, 4);
  assert.equal(gas.sheet('חזרה במרווחים').rows().length, 2);
  // Fewer rows than before: the old ones do not stay behind.
  call(gas, { secret, action: 'talkReport', items: [{ id: 4, kind: 'snapshot', user: 'אלין', state: ['אלין'], structures: [], review: [] }] });
  assert.equal(gas.sheet('מבנים').rows().length, 2);
  assert.equal(gas.sheet('חזרה במרווחים').rows().length, 1);
  const r = call(gas, { secret, action: 'talkReport', items: [{ id: 5, kind: 'session', row: ['2027-01-01', 'אלין', 'abc'] }, { id: 6, kind: 'errors', rows: [['2027-01-01', 'אלין', 'she are', 'she is', 's01', 'לא']] }] });
  assert.deepEqual(r.data.results.map((x) => x.ok), [true, true]);
  call(gas, { secret, action: 'talkReport', items: [{ id: 5, kind: 'session', row: ['2027-01-01', 'אלין', 'abc'] }] });
  assert.equal(gas.sheet('יומן סשנים').rows().length, 1, 'sent twice, written once');
  assert.equal(gas.sheet('יומן טעויות').rows()[0][3], 'she is');
});

test('setSetting changes one user\'s voice or teacher name, and nothing else', () => {
  const { gas, secret } = ready();
  const r = call(gas, { secret, action: 'talkReport', items: [
    { id: 1, kind: 'setSetting', user: 'אבא', key: 'voice', value: 'Kore' },
    { id: 2, kind: 'setSetting', user: 'אבא', key: 'code', value: 'hacked' },
    { id: 3, kind: 'setSetting', user: 'מישהו', key: 'voice', value: 'Kore' }
  ] }).data.results;
  assert.deepEqual(r.map((x) => x.ok), [true, false, false]);
  const s = gas.sheet('הגדרות').getDataRange().getValues();
  assert.deepEqual(s.find((x) => x[0] === 'voice').slice(2), ['Sulafat', 'Kore']);
  assert.notEqual(s.find((x) => x[0] === 'code')[3], 'hacked');
});

test('rows with a few possible values get a drop-down list', () => {
  const { gas } = ready();
  const sh = gas.sheet('הגדרות');
  const keys = sh.getDataRange().getValues().map((r) => r[0]);
  const listOf = (key) => (sh.rules.find((x) => x.row === keys.indexOf(key) + 1) || {}).list;
  assert.deepEqual(listOf('correction'), ['לפי השלב', 'כל שגיאה בעדינות']);
  assert.deepEqual(listOf('gender'), ['נקבה', 'זכר']);
  assert.deepEqual(listOf('keepTranscript'), ['כן', 'לא']);
  assert.ok(listOf('level').includes('B2'));
  assert.equal(listOf('name'), undefined);
});
