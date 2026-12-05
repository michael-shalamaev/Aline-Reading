// mirror.js — the rows the talk sheet shows (spec ch. 11). The database is the source of truth;
// after each session these rows are queued (reports.js) and written to the sheet:
//   snapshot  the user's rows in "מצב", "מבנים" and "חזרה במרווחים" are replaced
//   session   one row added to "יומן סשנים"
//   errors    rows added to "יומן טעויות"

import { describe } from './planner.js';

const STATUS_HE = { not_started: 'טרם התחיל', learning: 'בלימוד', mastered: 'נשלט', open: 'פתוח' };
const TYPE_HE = { DIAGNOSTIC: 'אבחון', UNIT_STAGE: 'שלב', REFRESH: 'ריענון', REVIEW: 'חזרה', FREE: 'שיחה חופשית' };

export function snapshotItem(userName, state, plan, cfg) {
  const where = describe(state, plan, cfg);
  const u = state.unit;
  return {
    kind: 'snapshot',
    user: userName,
    state: [userName, where.unit, where.stage, u && u.type === 'structure' ? u.loops : '', state.completed,
      state.lastCompletedDate, `${Math.min(state.diag.done, cfg.diagnosticSessions)}/${cfg.diagnosticSessions}`, state.open.join(', ')],
    structures: plan.filter((r) => r.kind === 'structure').map((r) => {
      const s = state.structures[r.id] || {};
      return [userName, r.id, r.name, STATUS_HE[s.status || 'not_started'] + (s.premastered ? ' (מהאבחון)' : ''),
        s.lastAcc ?? '', s.contexts || '', s.masteredDate || '', s.loops || ''];
    }),
    review: state.review.map((it) => [userName, it.corrected, it.original, it.structure, it.box, it.due])
  };
}

export function sessionItem(userName, date, sp, outcome, result, analysis, transcriptLink = '') {
  const id = sp.structure || (sp.reviewIds || []).join(' ');
  const a = analysis && sp.structure && analysis.structures ? analysis.structures[sp.structure] : null;
  const acc = a && a.needed ? Math.round((a.correct / a.needed) * 100) : '';
  return {
    kind: 'session',
    row: [date, userName, sp.sessionId, TYPE_HE[sp.type] || sp.type, id, sp.stage ?? '',
      Math.round((outcome.durationSec || 0) / 6) / 10, result.completed ? 'כן' : 'לא', result.advanced ? 'כן' : 'לא',
      acc, ((analysis && analysis.errors) || []).length, sp.warmup ? 'כן' : '', result.event,
      [outcome.interrupted ? 'נקטע' : '', outcome.reason || ''].filter(Boolean).join(' · '),
      Math.round((outcome.silenceSec || 0) / 6) / 10, outcome.turns || 0, sp.passage ? sp.passage.source : '', transcriptLink]
  };
}

export function errorsItem(userName, date, analysis) {
  const errors = (analysis && analysis.errors) || [];
  if (!errors.length) return null;
  return { kind: 'errors', rows: errors.map((e) => [date, userName, e.original || '', e.corrected || '', e.structure || '', e.selfCorrected ? 'כן' : 'לא']) };
}
