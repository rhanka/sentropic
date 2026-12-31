import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { bindDecisions, type DecisionAnswerDecision, type DossierLedger, type PagesComment } from '../src/decision-answer/index.js';
import { openLocalComments, readQuestions, writeQuestions } from '../src/exchange/index.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/exchange/decision-1-choice.json', import.meta.url), 'utf8')) as {
  ledger: DossierLedger;
  answers: { why: string; comment: PagesComment; decisions: DecisionAnswerDecision[] }[];
};

it.each(fixture.answers)('binds the supplied case $why', ({ comment, decisions }) => {
  expect(bindDecisions(fixture.ledger, comment)).toEqual(decisions);
});

it('excludes unknown attribution even with an owner flag and browser-session origin', () => {
  const imported = fixture.answers.at(-1)!.comment;
  expect(bindDecisions(fixture.ledger, { ...imported, isOwner: true, via: 'pages-browser-session' })).toEqual([]);
});

it('keeps comments on legacy dossiers and preserves typed decisions without a question block', () => {
  const source = readFileSync(new URL('./fixtures/exchange/full.yaml', import.meta.url), 'utf8');
  const legacy = '<script type="application/json" id="pages-decision-v1">' +
    JSON.stringify({ questions: [{ text: '🌱'.repeat(201) }] }) + '</script>';
  const local = openLocalComments({
    storage: null, document: { id: 'gdn-7vhstl', title: 'Garden notebook', version: '1.1' }, initial: source,
  });
  expect(legacy).not.toContain('id="document-questions"');
  expect(() => writeQuestions([{ id: 'water', label: 'Water', text: '🌱'.repeat(201) }])).toThrow();
  expect(() => readQuestions(legacy)).toThrow();
  expect(local.list()).toHaveLength(4);
  const typed = { ...fixture.answers[0].comment, choice: undefined, body: 'D1 C' };
  expect(bindDecisions(fixture.ledger, typed)).toMatchObject([{ binding: 'bound' }]);
});
