// writer.js — the session's passage, written by Gemini (spec 7.2): the learner is the hero, the
// structure used as many times as the stage needs, each use marked [[...]]. The answer is checked;
// if it is not good enough (or Gemini does not answer), the prepared passage is used instead.

import { models, generateJson } from './gemini.js';
import { passageFor } from './passages.js';
import { SCENES } from './curriculum.js';

const BUDGET_MS = 20000;

/** How many marked uses each stage needs (spec 7.2). */
export function marksRange(sp) {
  if (sp.type === 'REFRESH') return [5, 9];
  if (sp.type !== 'UNIT_STAGE') return [0, 99];
  return { 1: [6, 10], 2: [5, 9], 3: [3, 5], 4: [3, 5], 5: [1, 2] }[sp.stage] || [0, 99];
}

export function checkPassage(p, sp, user) {
  if (!p || typeof p.text !== 'string' || typeof p.title !== 'string') return 'no text';
  const marks = (p.text.match(/\[\[[^\]]+\]\]/g) || []).length;
  const [lo, hi] = marksRange(sp);
  if (sp.structure && (marks < lo || marks > hi)) return `marks ${marks} not in ${lo}-${hi}`;
  const words = p.text.replace(/\[\[|\]\]/g, '').split(/\s+/).filter(Boolean).length;
  if (words < 60 || words > 130) return `${words} words`;
  if (/[֐-׿]/.test(p.text + p.title)) return 'Hebrew in the passage';
  if (/[{}<>]/.test(p.text)) return 'leftover markup';
  if (!p.text.includes(user.nameEn || user.name)) return 'the learner is not in it';
  return '';
}

function prompt(sp, row, user) {
  const [lo, hi] = marksRange(sp);
  const he = user.gender === 'm' ? 'he/him/his' : 'she/her/her';
  const lines = [
    `Write a short passage in English for ${user.nameEn || user.name} (${user.description || 'a learner'}, level ${user.level || 'A1-A2'}).`,
    `${user.nameEn || user.name} is the hero of the passage (third person, ${he}).`,
    user.about ? `Use some of these real details about them (do not invent family members or pets beyond these): ${user.about}` : 'Do not invent family members by name.',
    'Length: 80 to 100 words. Simple, warm, a little funny. Short sentences.'
  ];
  if (row) {
    lines.push(`Scene: ${SCENES[row.scene] || row.scene}.`);
    lines.push(`Use the structure "${row.name}" (${row.example}) between ${lo} and ${hi} times, and put [[double brackets]] around each use of the structure, e.g. "She [[is]] happy".`);
    lines.push('Mark only the structure words, nothing else.');
  } else {
    lines.push('Scene: an ordinary week in their life, mixing past, present and future. No [[brackets]].');
  }
  lines.push('Return JSON: {"title": a short title, "text": the passage}.');
  return lines.join('\n');
}

const SCHEMA = { type: 'OBJECT', properties: { title: { type: 'STRING' }, text: { type: 'STRING' } }, required: ['title', 'text'] };

/**
 * The passage for this session: { title, text, highlighted, source: 'gemini'|'prepared', note }.
 * [[...]] stays in the text only when highlighted (stage 1).
 */
export async function writePassage(env, sp, plan, user) {
  const row = sp.structure ? plan.find((r) => r.id === sp.structure) : null;
  const highlight = sp.type === 'UNIT_STAGE' && sp.stage === 1;
  const finish = (p, source, note = '') => ({
    title: p.title,
    text: highlight ? p.text : p.text.replace(/\[\[|\]\]/g, ''),
    highlighted: highlight,
    source,
    note
  });
  const prepared = () => {
    const p = passageFor(sp.structure, { nameEn: user.nameEn, gender: user.gender, highlight: true });
    return { title: row ? row.name : 'My week', text: p.text };
  };
  if (!env.GEMINI_API_KEY) return finish(prepared(), 'prepared', 'no key');
  const t0 = Date.now();
  const notes = [];
  try {
    const { text: candidates } = await models(env);
    for (const model of candidates) {
      const left = BUDGET_MS - (Date.now() - t0);
      if (left < 3000) break;
      try {
        const p = await generateJson(env, model, prompt(sp, row, user), SCHEMA, Math.min(15000, left));
        const bad = checkPassage(p, sp, user);
        if (!bad) return finish(p, 'gemini', model);
        notes.push(`${model}: ${bad}`);
      } catch (e) {
        notes.push(`${model}: ${String(e.message).slice(0, 80)}`);
      }
    }
  } catch (e) {
    notes.push(String(e.message).slice(0, 120));
  }
  return finish(prepared(), 'prepared', notes.join(' | '));
}
