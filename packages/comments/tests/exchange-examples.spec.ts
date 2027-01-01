import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  locatePlace, makeShareable, mergeExchange, openLocalComments, planImport, readAnswers, readExchange,
  readQuestions, writeExchange, type DocumentView, type ExchangeFile, type Passage,
} from '../src/exchange/index.js';

const dir = new URL('./fixtures/exchange/', import.meta.url);
const source = (name: string) => readFileSync(new URL(name, dir), 'utf8');
const yaml = (name: string) => readExchange(source(name + '.yaml'));
const withoutComments = (input: string) => input.split('\n').filter(line => !line.startsWith('#')).join('\n');
const files = readdirSync(dir);
const questions = readQuestions(source('questions-1.html').split(/<\/?script[^>]*>/)[1]);
const body = (label: string, words: string): Passage => ({ label, words, mark: null, part: 'body' });
const passages = new Map<string, Passage>([
  ['gdn-4dax7a', body('1. Gate and shed, paragraph 1', 'Tools go back in the shed before dusk.')],
  ['gdn-y36104', body('1. Gate and shed, paragraph 2', 'The last person locks the gate.')],
  ['gdn-ll4ocx', body('3. Seeds, paragraph 1', 'Bring seeds in paper bags, with the year written on them.')],
  ['gdn-xc08to', body('2. Compost, paragraph 1', 'The two bins are turned every Saturday morning.')],
  ['gdn-xc08to~origin', { ...body('2. Compost, paragraph 1, origin', 'Turn the heap once a month.'), part: 'origin' }],
  ...questions.map((question): [string, Passage] => [question.id, {
    ...question, part: 'question', words: question.text,
    mark: question.id === 'gdn-unq51j' ? null : question.options ? 'open' : 'internal',
  }]),
]);
const view: DocumentView = {
  id: 'gdn-7vhstl', version: '1.1', title: 'Elm Street garden notebook', mark: 'internal',
  passage(id, row, column) {
    if (id !== 'gdn-h08vnd') return passages.get(id) ?? null;
    const table = body('1. Gate and shed, table 1', 'Who opens the gate');
    if (row === 'gdn-s03b2w') return { ...table, missing: 'row' };
    if (column === '6uhtav') return { ...table, missing: 'column' };
    return table;
  },
};

it.each(files.filter(name => /^merge-.*-result\.yaml$/.test(name)))('merges to %s in either order, including repeats', name => {
  const suffix = name.replace('-result.yaml', '');
  const left = yaml(suffix + '-a');
  const right = yaml(suffix + '-b');
  const expected = withoutComments(source(name));
  for (const [first, second] of [[left, right], [right, left]]) {
    const result = mergeExchange(first, second);
    expect(withoutComments(writeExchange(result))).toBe(expected);
    expect(withoutComments(writeExchange(mergeExchange(mergeExchange(result, first), second)))).toBe(expected);
  }
});

it.each([
  ['place-1-words-changed', { outcome: 'source-changed', missing: 'words' }, 'gdn-xc08to'],
  ['place-2-block-cut', { outcome: 'source-changed', missing: 'words' }, 'gdn-4dax7a'],
  ['place-3-block-removed', { outcome: 'unresolved', missing: 'block' }, 'gdn-c0y0rr'],
  ['place-4-row-removed', { outcome: 'source-changed', missing: 'row' }, 'gdn-h08vnd'],
  ['place-5-column-removed', { outcome: 'source-changed', missing: 'column' }, 'gdn-h08vnd'],
  ['place-6-other-version', { outcome: 'exact' }, 'gdn-ll4ocx'],
  ['place-7-other-document', { outcome: 'unavailable' }, 'bee-wn6a09'],
] as const)('locates %s without rewriting the saved place', (name, outcome, anchor) => {
  const file = yaml(name);
  const thread = file.threads![0];
  const target = file.document.id === view.id ? view : null;
  expect(locatePlace(thread.place, target)).toEqual(outcome);
  if (target) {
    expect(thread.place).toMatchObject({ block: anchor });
    expect(thread.version).toBe('1.0');
  } else {
    expect(file.document.id).toBe(anchor);
    const local = openLocalComments({ storage: null, document: yaml('full').document });
    const plan = local.plan(writeExchange(file), view);
    expect(plan).toMatchObject({ otherDocument: true, lost: [thread.id] });
    local.apply(plan, { changed: false, deleted: false, own: false, states: false });
    expect(local.list()).toEqual([]);
    expect(local.others()).toEqual([file]);
  }
  if (name === 'place-3-block-removed') {
    const removed = { ...view, passage: () => ({ ...body('Removed paragraph', ''), removed: true as const }) };
    expect(locatePlace(thread.place, removed)).toEqual({ ...outcome, removed: true });
  }
});

const visible = new Set([4, 5, 8, 9, 15]);
it.each(files.filter(file => file.startsWith('shareable-') && !/^shareable-1[234]-/.test(file)))
  ('filters %s against the current document', name => {
  const caseNumber = Number(name.split('-')[1]);
  const file = readExchange(source(name));
  const current = caseNumber === 3 ? { ...view, mark: null } : view;
  const result = makeShareable(file, current);
  expect(result.removed).toBe(visible.has(caseNumber) || caseNumber === 11 ? 0 : 1);
  expect(result.threads?.map(thread => thread.messages)).toEqual(visible.has(caseNumber)
    ? file.threads!.map(thread => thread.messages) : undefined);
  expect(result.document).toEqual({ id: view.id, version: view.version, title: view.title });
});

it('keeps exactly the three public threads from the mixed example and rewrites the label', () => {
  const result = makeShareable(yaml('shareable-14-mixed'), view);
  expect(withoutComments(writeExchange(result))).toBe(withoutComments(source('shareable-14-mixed-result.yaml')));
});

it.each([
  ['shareable-12-no-document', null, 'no-document'],
  ['shareable-13-no-version', { ...view, version: null }, 'no-version'],
] as const)('refuses to share %s', (name, current, code) => {
  const file = yaml(name);
  expect(() => makeShareable(file, current)).toThrow(expect.objectContaining({ code }));
  expect(readExchange(writeExchange(file))).toEqual(file);
});

function answers(file: ExchangeFile, questionId: string) {
  const question = questions.find(candidate => candidate.id === questionId)!;
  const given = file.threads!.flatMap(({ place, messages, version }) => {
    if (place.kind === 'document' || place.block !== questionId) return [];
    return (messages ?? []).flatMap(message => 'deleted' in message ? [] : [{
      id: message.id, person: message.key, quote: place.quote!,
      date: message.edited ?? message.created, version: version ?? null, choice: message.choice,
    }]);
  });
  return readAnswers(question, view.version, given);
}

it('keeps plain remarks beside all three recorded selections', () => {
  const file = yaml('choice-1-every-form');
  expect(answers(file, 'gdn-xaz5p5').map(answer => answer.counts)).toEqual([true, true]);
  expect(answers(file, 'gdn-unq51j')).toEqual(expect.arrayContaining([
    expect.objectContaining({ counts: true, choice: expect.arrayContaining([{ id: 'gdn-c9k4wf', words: 'The garden fund', status: 'same' }]) }),
    expect.objectContaining({ counts: false, choice: [] }),
  ]));
});

it('retains removed and rewritten answer words without counting them', () => {
  const gone = yaml('choice-2-removed-option');
  expect(locatePlace(gone.threads![0].place, view)).toEqual({ outcome: 'exact' });
  expect(answers(gone, 'gdn-xaz5p5')).toMatchObject([
    { current: false, counts: false, choice: [{ status: 'gone', words: 'Only the first Friday of the month' }] },
  ]);
  const changed = yaml('choice-3-other-words');
  expect(changed.threads!.map(thread => locatePlace(thread.place, view))).toEqual([
    { outcome: 'exact' }, { outcome: 'source-changed', missing: 'words' },
  ]);
  expect(answers(changed, 'gdn-xaz5p5')).toMatchObject([{ counts: false, choice: [{ status: 'words', words: 'Yes, in summer' }] }]);
  expect(answers(changed, 'gdn-7mfq3e')).toMatchObject([{ counts: false, choice: [{ status: 'same', words: 'Team one' }] }]);
});

it('keeps the current answer above an older answer edited later', () => {
  const result = answers(yaml('choice-4-next-version'), 'gdn-xaz5p5');
  expect(result).toMatchObject([
    { current: true, counts: true, choice: [{ words: 'No' }] },
    { current: false, counts: false, choice: [{ words: 'Yes, every Friday' }] },
  ]);
});
