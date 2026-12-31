import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chosenIn, questionFields, receiptOf, selections, unanswered, type Question } from '../src/ui/chat/questions.ts';

const limits = { selections: 16, characters: 10 };
const single: Question = {
  header: 'Database', question: 'Where?', freeText: false, multiSelect: false,
  options: ['Zulu', 'Alpha', 'India'].map((label, index) => ({ label, value: String(index) })),
};
const several = { ...single, header: 'Suites', question: 'Which?', multiSelect: true, freeText: true };
const first = { fieldId: 'choice-0', type: 'selection' as const, optionIds: ['1'] };
const second = { fieldId: 'choice-1', type: 'selection' as const, optionIds: ['2', '0'] };
const words = { fieldId: 'words-1', type: 'text' as const, text: 'my reply' };

test('the form follows request order and emits option positions in source order', () => {
  const questions = [{ ...single, freeText: true }, several];
  const fields = questionFields(questions, limits, 'Or type', 'Several');
  assert.deepEqual(fields.map(field => field.description), [undefined, undefined, 'Several', undefined]);
  assert.deepEqual(fields.map(field => field.type), ['single-choice', 'text', 'multiple-choice', 'text']);
  assert.deepEqual(fields[0].options?.map(option => option.label), ['Zulu', 'Alpha', 'India']);
  assert.equal(fields[2].maxSelected, 16);
  assert.equal(fields[3].maxLength, 10);
  assert.deepEqual(selections(questions, [second, first], limits), [{ options: [1] }, { options: [0, 2] }]);
  assert.deepEqual(selections(questions, [first, words], limits), [{ options: [1] }, { options: [], words: words.text }]);
});

test('no partial, mixed, repeated, out-of-bounds or oversized answer leaves the form', () => {
  for (const entries of [[first], [first, second, words], [first, first], [first, { ...words, text: ' ' }],
    [first, { ...words, text: 'x'.repeat(11) }], [{ ...first, optionIds: ['0', '1'] }, second],
    [first, { ...second, optionIds: ['1', '1'] }], [first, { ...second, optionIds: ['3'] }]]) {
    assert.equal(selections([single, several], entries, limits), undefined);
  }
  assert.equal(selections([single, several], [first, second], { ...limits, selections: 1 }), undefined);
  assert.equal(selections([single, single], [first, words], limits), undefined);
});

test('the questions that lack an answer of their own are told apart', () => {
  const names = (...entries: Parameters<typeof unanswered>[1][number][]) => unanswered([single, several], entries).map(({ header }) => header);
  assert.deepEqual([names(), names(first), names(second), names(first, second), names(first, words)], [['Database', 'Suites'], ['Suites'], ['Database'], [], []]);
  assert.deepEqual([names(second, words), names(first, second, words)], [['Database', 'Suites'], ['Suites']], 'a choice and a text are two answers');
});

test('a card sends one answer for each of its questions, and nothing that it does not offer', () => {
  const read = (value: unknown, groups = [single, several]) => chosenIn(groups, typeof value === 'string' ? value : JSON.stringify(value));
  const good = [{ options: [1] }, { options: [2, 0] }];
  assert.deepEqual(read(good), good);
  const written = [{ options: [0] }, { options: [], words: 'my reply' }];
  assert.deepEqual(read(written), written);
  const [one, two] = good;
  for (const value of ['', 'deny', '1', 'null', '{}', '"ab"', [], [one], [one, two, two], [one, null], [one, {}], [one, { options: [] }], [one, { options: [3] }],
    [one, { options: [-1] }], [one, { options: [0.5] }], [one, { options: ['1'] }], [one, { options: [1, 1] }], [{ options: [0, 1] }, two],
    [{ options: [], words: 'x' }, two], [one, { options: [0], words: 'x' }], [one, { options: [], words: ' ' }], [one, { options: [], words: 5 }]]) {
    assert.equal(read(value), undefined, JSON.stringify(value));
  }
});

test('the receipt puts each answer under its question', () => {
  assert.deepEqual(receiptOf([{ options: [1] }, { options: [], words: 'my reply' }, { options: [0, 2] }]), [
    { fieldId: 'choice-0', type: 'selection', optionIds: ['1'] }, { fieldId: 'choice-1', type: 'text', text: 'my reply' },
    { fieldId: 'choice-2', type: 'selection', optionIds: ['0', '2'] },
  ]);
});
