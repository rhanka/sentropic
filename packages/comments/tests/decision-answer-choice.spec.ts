import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { bindDecisions, type DecisionAnswerDecision, type DossierLedger, type PagesComment } from '../src/decision-answer/index.js';
import { openLocalComments, readExchange, readQuestions, writeQuestions } from '../src/exchange/index.js';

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

it.each([
  { via: undefined, attribution: undefined },
  { via: 'pages-browser-session', attribution: undefined },
  { via: 'pages-browser-session', attribution: 'human' },
  { via: 'pages-browser-session', attribution: { variant: 1 } },
  { via: 'pages-browser-session', attribution: { nested: { variant: 'human' } } },
  { via: 'pages-browser-session ', attribution: { variant: 'human' } },
])('requires explicit browser provenance for a structured choice (%j)', provenance => {
  expect(bindDecisions(fixture.ledger, { ...fixture.answers[0].comment, ...provenance })).toEqual([]);
});

it.each([false, true])('keeps the historical marker after the question is removed (archived=%s)', archived => {
  const { ledger } = fixture;
  const comment = { ...fixture.answers[0].comment, archived };
  const old = ledger.releases.find(release => release.releaseId === comment.threadReleaseId)!;
  const next = { ...ledger, currentReleaseId: 'next', releases: [old, { releaseId: 'next', questions: [] }] };
  expect(bindDecisions(next, comment)).toMatchObject([{
    code: fixture.answers[0].decisions[0].code, binding: archived ? 'archived' : 'stale-release',
    optionCode: null, questionId: null, optionId: null,
  }]);
});

it.each([{ options: [] }, { options: ['same', 'same'] }, { options: ['same', 'unknown'] }])
  ('leaves non-single selections unanswered ($options)', ({ options }) => {
  const comment = fixture.answers[0].comment;
  expect(bindDecisions(fixture.ledger, { ...comment, choice: { ...comment.choice!, options } }))
    .toMatchObject([{ binding: 'unanswered', optionId: null }]);
});

it('requires the exact ledger question id for a structured answer', () => {
  const comment = fixture.answers[0].comment;
  const choice = { ...comment.choice!, question: comment.choice!.question.toUpperCase() };
  expect(bindDecisions(fixture.ledger, { ...comment, choice })).toEqual([]);
});

it('keeps comments on legacy dossiers and preserves typed decisions without a question block', () => {
  const source = readFileSync(new URL('./fixtures/exchange/full.yaml', import.meta.url), 'utf8');
  const legacy = '<script type="application/json" id="pages-decision-v1">' +
    JSON.stringify({ questions: [{ text: '🌱'.repeat(201) }] }) + '</script>';
  const local = openLocalComments({
    storage: null, document: { id: 'gdn-7vhstl', title: 'Garden notebook', version: '1.1' }, initial: source,
  });
  expect(legacy).not.toContain('id="document-questions"');
  expect(() => writeQuestions([{ id: 'water', label: 'Water', text: '🌱'.repeat(201) }]))
    .toThrow(expect.objectContaining({ code: 'invalid' }));
  expect(() => readQuestions(legacy)).toThrow(expect.objectContaining({ code: 'not-allowed' }));
  expect(local.list()).toEqual(readExchange(source).threads!.map(thread => ({
    ...thread, messages: thread.messages!.filter(message => !('deleted' in message)),
  })));
  const typed = { ...fixture.answers[0].comment, choice: undefined, body: 'D1 C' };
  expect(bindDecisions(fixture.ledger, typed)).toMatchObject([{ binding: 'bound' }]);
});
