// sample.js — milestone 1 only: a fixed passage, so the whole path (page → server → page)
// works before Gemini writes real passages in milestone 2. The user is the hero (spec ch. 7):
// {name} is replaced with the user's English name.

export const SAMPLE_PASSAGE = {
  title: 'A Day at Home',
  text: '{name} is at home today. It is a sunny morning and the sky is blue. ' +
    'The kitchen is warm and the breakfast is on the table. ' +
    '"Where are my shoes?" {name} asks. The shoes are under the bed! ' +
    'The family is in the living room. They are happy and a little bit noisy. ' +
    '"Are you ready?" Mom asks. "Yes, I am ready!" says {name}. ' +
    'The park is near the house, and the friends are there. It is a good day.',
  structure: 'to be (present): am / is / are'
};

/** The sample passage with the user as the hero. */
export function samplePassage(nameEn) {
  return { ...SAMPLE_PASSAGE, text: SAMPLE_PASSAGE.text.split('{name}').join(nameEn) };
}
