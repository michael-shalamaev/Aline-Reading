// Run: node --test tests/
// Word splitting (page vs server) and the alignment that turns heard words into errors.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { tokenize, normWord, wordsHtml } from '../js/text.js';
import { alignPage, summarize, followPosition, pageBelow } from '../js/scoring.js';

const heard = (s, acc = 95) => s.split(' ').map((word) => ({ word, acc, err: 'None' }));

test('page and server split words the same way', () => {
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(readFileSync(new URL('../server/Util.gs', import.meta.url), 'utf8'), ctx);
  const samples = [
    'Mia said, "Let\'s go!" They didn’t wait.\n\nThe end.',
    'It was a well known place, and twenty one cats lived there...',
    '"Wow," she whispered — the dragon\'s eyes were big.'
  ];
  for (const s of samples) {
    assert.deepEqual(Array.from(ctx.tokenize(s)), tokenize(s));
    assert.equal(ctx.normWord("Didn’t"), normWord("didn't"));
  }
});

test('html wraps every word exactly once, in order', () => {
  const text = 'Hello, Mia!\n\nShe smiled.';
  const html = wordsHtml(text);
  const idx = [...html.matchAll(/data-i="(\d+)">([^<]+)</g)].map((m) => [Number(m[1]), m[2]]);
  assert.deepEqual(idx, [[0, 'Hello'], [1, 'Mia'], [2, 'She'], [3, 'smiled']]);
  assert.equal((html.match(/<p>/g) || []).length, 2);
});

test('perfect reading has no errors', () => {
  const ref = tokenize('The little cat sat on the warm red mat.');
  const r = alignPage(ref, heard('the little cat sat on the warm red mat'));
  assert.deepEqual(summarize(r.statuses, r.insertions).errors, 0);
});

test('skipped word is an omission, extra word an insertion', () => {
  const ref = tokenize('The little cat sat on the warm red mat.');
  const r = alignPage(ref, heard('the cat sat on the big warm red mat'));
  assert.equal(r.statuses[1], 'om');
  assert.equal(r.insertions, 1);
  assert.equal(summarize(r.statuses, r.insertions).errors, 2);
});

test('pronunciation: only the score against the parent threshold counts, not the Microsoft label', () => {
  const ref = tokenize('The cat sat');
  const h = heard('the cat sat');
  h[1].acc = 30;
  h[2].acc = 58;
  h[2].err = 'Mispronunciation'; // Microsoft labels everything under 60
  assert.deepEqual(alignPage(ref, h, new Set(), 55).statuses, ['ok', 'mis', 'ok']);
  assert.deepEqual(alignPage(ref, h, new Set(), 0).statuses, ['ok', 'ok', 'ok'], '0 = pronunciation never counts');
});

test('repeating a word to self-correct and fillers are not insertions', () => {
  const ref = tokenize('The dragon flew over the hill.');
  const r = alignPage(ref, heard('the um the dragon flew flew over the hill'));
  assert.equal(r.insertions, 0);
  assert.equal(summarize(r.statuses, r.insertions).errors, 0);
});

test('a hinted word said well is marked as a hint but is no error; not said or said badly, it is', () => {
  const ref = tokenize('A beautiful butterfly landed.');
  const r = alignPage(ref, heard('a beautiful butterfly landed'), new Set([1]));
  assert.equal(r.statuses[1], 'hint');
  const sum = summarize(r.statuses, r.insertions);
  assert.equal(sum.errors, 0);
  assert.equal(sum.hint, 1, 'still counted as a hint, for the parent');
  assert.equal(sum.acc, 100);
  const skipped = alignPage(ref, heard('a butterfly landed'), new Set([1]));
  assert.equal(skipped.statuses[1], 'om');
  assert.equal(summarize(skipped.statuses, skipped.insertions).errors, 1);
});

test('recognizer spelling of a name differs by one letter: still a match', () => {
  const ref = tokenize('Maddie ran home.');
  const r = alignPage(ref, heard('maddy ran home'));
  assert.equal(r.statuses[0], 'ok');
});

test('contractions match with or without apostrophe', () => {
  const ref = tokenize("She didn’t know.");
  const r = alignPage(ref, heard("she didn't know"));
  assert.equal(summarize(r.statuses, r.insertions).errors, 0);
});

test('saying nothing makes every word an omission', () => {
  const ref = tokenize('One two three.');
  const r = alignPage(ref, []);
  assert.deepEqual(r.statuses, ['om', 'om', 'om']);
});

test('live position follows reading and skips over a missed word', () => {
  const ref = tokenize('The little cat sat on the mat.');
  assert.equal(followPosition(ref, ['the', 'little']), 2);
  assert.equal(followPosition(ref, ['the', 'cat', 'sat']), 4);
  assert.equal(followPosition(ref, 'the little cat sat on the mat'.split(' ')), ref.length);
});

test('live position jumps after a skipped line', () => {
  const ref = tokenize('One two three four five six seven eight nine ten eleven twelve.');
  assert.equal(followPosition(ref, ['one', 'two', 'nine', 'ten', 'eleven']), 11);
});

test('a word said again right away counts by its better try', () => {
  const ref = tokenize('The cats sleep.');
  const h = [{ word: 'the', acc: 95 }, { word: 'cats', acc: 30 }, { word: 'cats', acc: 90 }, { word: 'sleep', acc: 95 }];
  const r = alignPage(ref, h);
  assert.deepEqual(r.statuses, ['ok', 'ok', 'ok']);
  assert.equal(r.insertions, 0);
});

test('a word the text itself repeats is not merged', () => {
  const ref = tokenize('Oliver. Oliver has fur.');
  const h = [{ word: 'oliver', acc: 95 }, { word: 'oliver', acc: 20 }, { word: 'has', acc: 95 }, { word: 'fur', acc: 95 }];
  const r = alignPage(ref, h);
  assert.deepEqual(r.statuses, ['ok', 'mis', 'ok', 'ok']);
});

test('page verdict on the phone matches the server rule', () => {
  const child = { passByErrors: false, passPercent: 85, maxErrors: 40 };
  assert.equal(pageBelow({ acc: 84.9, errors: 12, n: 80 }, child, 400), true);
  assert.equal(pageBelow({ acc: 85, errors: 12, n: 80 }, child, 400), false);
  const byErr = { passByErrors: true, maxErrors: 40 };
  assert.equal(pageBelow({ acc: 0, errors: 8, n: 80 }, byErr, 400), false);
  assert.equal(pageBelow({ acc: 0, errors: 9, n: 80 }, byErr, 400), true);
});

test('another word said instead ("Natasha" for "Maya") is one error of its own, not a skip plus an extra word', () => {
  const ref = tokenize('Maya runs to the big tree.');
  const r = alignPage(ref, heard('natasha runs to the big tree'));
  assert.deepEqual(r.statuses, ['sub', 'ok', 'ok', 'ok', 'ok', 'ok']);
  assert.equal(r.said[0], 'natasha');
  assert.equal(r.insertions, 0);
  const s = summarize(r.statuses, r.insertions);
  assert.equal(s.errors, 1);
  assert.equal(s.sub, 1);
});

test('a skipped word stays a skip; a different word somewhere else stays an extra word', () => {
  const ref = tokenize('The little cat sat on the warm red mat.');
  const r = alignPage(ref, heard('the cat sat on the warm red soft mat'));
  assert.equal(r.statuses[1], 'om');
  assert.equal(r.insertions, 1);
});

test('two words replaced by one: one "another word", one skip', () => {
  const ref = tokenize('She saw a big brown dog today.');
  const r = alignPage(ref, heard('she saw a puppy dog today'));
  assert.deepEqual(r.statuses.slice(3, 5).sort(), ['om', 'sub']);
  assert.equal(r.insertions, 0);
});

test('answer key: phone and server compute the same, and only the right option matches', async () => {
  const { answerKey, checkAnswer } = await import('../js/answers.js');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(readFileSync(new URL('../server/Util.gs', import.meta.url), 'utf8'), ctx);
  for (const [id, ref, a] of [['5887a305', 'p0', 2], ['abc', 'f2', 0], ['x1y2z3w4', 'p11', 3]]) {
    assert.equal(answerKey(id, ref, a), ctx.answerKey(id, ref, a));
    const q = { options: ['a', 'b', 'c', 'd'], key: ctx.answerKey(id, ref, a) };
    assert.deepEqual(checkAnswer(id, ref, q, a), { correct: true, choice: a, correctIndex: a });
    assert.equal(checkAnswer(id, ref, q, (a + 1) % 4).correct, false);
  }
  assert.equal(checkAnswer('id', 'p0', { options: ['a', 'b'] }, 0), null, 'no key: wait for the server');
});

test('a lone "a"/"the" Microsoft did not hear is not counted; a skipped line with them is', () => {
  const ref = tokenize('She stays as still as a statue.');
  const r = alignPage(ref, heard('she stays as still as statue'));
  assert.equal(summarize(r.statuses, r.insertions).errors, 0);
  const ref2 = tokenize('The cat ran to the big tree and sat.');
  const r2 = alignPage(ref2, heard('the cat ran sat'));
  assert.deepEqual(r2.statuses.slice(3, 8), ['om', 'om', 'om', 'om', 'om']);
});

test('going back to read a phrase again is not counted as extra words', () => {
  const ref = tokenize('Ben and his dog followed the little creature through the shady woods. They walked past big bushes.');
  const r = alignPage(ref, heard('ben and his dog followed the little creature the little creature through the shady woods they walked past big bushes'));
  assert.equal(r.insertions, 0);
  const r2 = alignPage(ref, heard('ben and his dog followed the little creature through the shady woods ben and his dog followed they walked past big bushes'));
  assert.equal(r2.insertions, 0, 'a whole sentence read again');
});

test('words that are not in the text nearby are extra words, and are listed', () => {
  const ref = tokenize('The little fox felt much better and warmer.');
  const r = alignPage(ref, heard('the little fox felt much better pizza robot and warmer'));
  assert.equal(r.insertions, 2);
  assert.deepEqual(r.extraWords, ['pizza', 'robot']);
});

test('going back further than a few words to read again is not an error: any word of the page', () => {
  const ref = tokenize('Ben and his dog followed the little creature through the shady woods. They walked past big bushes and tall trees until the sun went down behind the hill.');
  const r = alignPage(ref, heard('ben and his dog followed the little creature through the shady woods they walked past big bushes and tall trees until ben and his dog followed the sun went down behind the hill'));
  assert.equal(r.insertions, 0);
  assert.equal(summarize(r.statuses, r.insertions).errors, 0);
});

test('sounding a long word out: the pieces are not errors, the word said in the end counts', () => {
  const ref = tokenize('The elephant drank water.');
  const r = alignPage(ref, heard('the elle if ant elephant drank water'));
  assert.equal(r.insertions, 0);
  assert.deepEqual(r.statuses, ['ok', 'ok', 'ok', 'ok']);
  // Pieces of a word, but the word itself never said: the pieces stand in for it ("another word").
  const r2 = alignPage(ref, heard('the elle if ant drank water'));
  assert.notEqual(r2.statuses[1], 'ok');
  // Not pieces: a different first letter, or far longer than the word, are still extra words.
  const r3 = alignPage(ref, heard('the pizza elephant drank water'));
  assert.equal(r3.insertions, 1);
  const r4 = alignPage(tokenize('The tiger ran home.'), heard('the tall tower terrible tiger ran home'));
  assert.ok(r4.insertions >= 1, 'too many letters for pieces of "tiger"');
});
