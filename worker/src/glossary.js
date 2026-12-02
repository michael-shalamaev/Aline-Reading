// glossary.js — the Hebrew meaning of every word of a story, as used on its page, so a word
// the child taps while reading shows its meaning at once. Made in the background right
// after the story is shown, and kept with the story.

import { askGemini } from './stories.js';
import { tokenize, normWord } from './util.js';

const GLOSSARY_BUDGET_MS = 60000;

function glossarySchema() {
  return {
    type: 'OBJECT',
    properties: {
      pages: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            words: {
              type: 'ARRAY',
              items: { type: 'OBJECT', properties: { w: { type: 'STRING' }, he: { type: 'STRING' } }, required: ['w', 'he'] }
            }
          },
          required: ['words']
        }
      }
    },
    required: ['pages']
  };
}

export function glossaryPrompt(story) {
  return [
    'Below is a children\'s story in English, page by page.',
    'For each page, in order, list every distinct word that appears on that page (as written, in lowercase),',
    'with its meaning in Hebrew as used in that sentence: one to three Hebrew words.',
    'Do not skip any word, also short ones. For names of people or places, write the name in Hebrew letters.',
    '',
    ...story.pages.map((p, i) => 'Page ' + (i + 1) + ': ' + p.text)
  ].join('\n');
}

/** Per page: { word in lowercase: Hebrew meaning }, only for words that are on that page. */
export function validateGlossary(raw, story) {
  const pages = (raw && Array.isArray(raw.pages)) ? raw.pages : [];
  return story.pages.map((p, i) => {
    const onPage = new Set(tokenize(p.text).map(normWord));
    const out = {};
    for (const e of ((pages[i] && pages[i].words) || [])) {
      const w = normWord(String((e && e.w) || ''));
      const he = String((e && e.he) || '').trim().slice(0, 40);
      if (w && he && onPage.has(w) && !out[w]) out[w] = he;
    }
    return out;
  });
}

export async function makeGlossary(env, story) {
  const raw = await askGemini(env, glossaryPrompt(story), glossarySchema(), Date.now() + GLOSSARY_BUDGET_MS);
  return validateGlossary(raw, story);
}
