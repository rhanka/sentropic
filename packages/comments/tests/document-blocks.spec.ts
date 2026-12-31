import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  answerBody, EXCHANGE_LIMITS, readAnswerBody, readAnswers, readDocumentSet, readQuestions,
  readReferences, writeDocumentSet, writeQuestions, writeReferences,
  type DocumentQuestion, type DocumentSet, type ReferencesBlock,
} from '../src/exchange/index.js';

const question: DocumentQuestion = { id: 'water', label: 'Water', text: 'How should we water the garden?',
  options: [{ id: 'rain', label: 'Collect rainwater' }, { id: 'tap', label: 'Use the tap' }] };

const examples = (name: string) => readFileSync(new URL('./fixtures/exchange/' + name + '.html', import.meta.url), 'utf8');
const block = (html: string) => /<script type="application\/json" id="document-questions">([\s\S]*?)<\/script>/.exec(html)![1];

const references = (): ReferencesBlock => ({
  format: 'document-references/1', version: '2', languages: ['fr', 'en'],
  documents: [{ id: 'garden', name: 'Garden', title: ['Jardin', 'Garden'] }],
  places: [{ anchor: 'chapter', label: ['Chapitre', 'Chapter'] },
    { anchor: 'paragraph', in: 0, label: '1' }, { anchor: 'ontology', document: 0 }],
  references: [
    { id: 'water', kind: 'concept', title: ['Eau', 'Water'], passages: [1], type: 1,
      links: [{ word: ['nourrit', 'feeds'], to: [0] }] },
    { id: 'resource', kind: 'concept', title: ['Ressource', 'Resource'], target: 2 },
    { id: 'more', kind: 'passage', passages: [0], target: 1 },
  ],
});

describe('document questions', () => {
  it('round trips the supplied questions and refuses an author field', () => {
    const questions = readQuestions(block(examples('questions-1')));
    expect(questions).toHaveLength(4);
    expect(readQuestions(writeQuestions(questions))).toEqual(questions);
    expect(() => readQuestions(block(examples('questions-2-author'))))
      .toThrow(expect.objectContaining({ code: 'unknown-field', field: 'questions[0].author' }));
  });

  it('applies the same code point and case-insensitive ID limits in both directions', () => {
    const value = { ...question, text: '🌱'.repeat(200) };
    expect(readQuestions(writeQuestions([value]))).toEqual([value]);
    const oversized = { ...value, text: value.text + '🌱' };
    expect(() => writeQuestions([oversized])).toThrow(expect.objectContaining({ field: 'questions[0].text' }));
    expect(() => readQuestions(JSON.stringify({ format: 'document-questions/1', questions: [oversized] })))
      .toThrow(expect.objectContaining({ field: 'questions[0].text' }));
    expect(() => writeQuestions([value, { ...value, id: 'WATER' }]))
      .toThrow(expect.objectContaining({ code: 'duplicate', field: 'questions[1].id' }));
  });

  it('enforces the escaped byte limit on both sides', () => {
    const questions = Array.from({ length: 500 }, (_, index) => ({
      id: 'question-' + index, label: 'Water', text: '<'.repeat(125),
    }));
    const input = JSON.stringify({ format: 'document-questions/1', questions });
    for (const operation of [() => readQuestions(input), () => writeQuestions(questions)])
      expect(operation).toThrow(expect.objectContaining({ code: 'too-large', field: '$' }));
  });

  it('preserves answer words, and counts only the latest applicable answer for a person', () => {
    const answer = { choice: [{ id: 'rain', words: 'Collect rainwater' }], text: 'In a barrel.' };
    expect(readAnswerBody(answerBody(answer), ['rain'])).toEqual(answer);
    const given = { id: 'new', person: 'reader', quote: question.text, date: '2027-03-07', version: '2',
      choice: answer.choice };
    expect(readAnswers(question, '2', [{ ...given, id: 'old', date: '2027-03-06', version: '1' }, given]))
      .toEqual([
        { id: 'new', current: true, counts: true, choice: [{ ...answer.choice[0], status: 'same' }] },
        { id: 'old', current: false, counts: false, choice: [{ ...answer.choice[0], status: 'same' }] },
      ]);
    expect(readAnswers(question, '2', [{ ...given, choice: [{ id: 'tap', words: 'Use a hose' }] }])[0])
      .toMatchObject({ counts: false, choice: [{ status: 'words' }] });
  });
});

describe('document references', () => {
  it('localizes text and resolves positions to shared entries and places', () => {
    const wire = writeReferences(references());
    const { references: entries, places, documents } = readReferences(wire, 'en');
    expect(entries[0].title).toBe('Water');
    expect(entries[0].links![0].to[0]).toBe(entries[0]);
    expect(entries[0].type).toBe(entries[1]);
    expect(entries[0].passages![0]).toBe(places[1]);
    expect(places[1].in).toBe(places[0]);
    expect(places[2].document).toBe(documents[0]);
    expect(entries[2].title).toBe('1');
    expect(readReferences(wire, 'es').references[0].title).toBe('Eau');
  });

  it('refuses a type cycle and reports the same path for reader and writer', () => {
    const value = references();
    value.references[1].type = 0;
    for (const operation of [() => writeReferences(value), () => readReferences(JSON.stringify(value))])
      expect(operation).toThrow(expect.objectContaining({ code: 'invalid', field: 'references[0].type' }));
  });

  it('enforces size before nesting and stops at the depth limit', () => {
    expect(() => readReferences('['.repeat(EXCHANGE_LIMITS.bytes)))
      .toThrow(expect.objectContaining({ code: 'not-allowed', field: '$' }));
    expect(() => readReferences('['.repeat(EXCHANGE_LIMITS.bytes + 1)))
      .toThrow(expect.objectContaining({ code: 'too-large', field: '$' }));
    expect(() => readQuestions('['.repeat(256 * 1024)))
      .toThrow(expect.objectContaining({ code: 'not-allowed', field: '$' }));
  });

  it('checks document-set entries against the anchors supplied by the build', () => {
    const set: DocumentSet = { format: 'document-set/1', documents: [
      { id: 'garden', name: 'Garden', title: 'Garden notebook', file: 'garden.html', entries: { water: 'chapter' } },
    ] };
    const options = { documentId: 'garden', anchors: new Map([['garden', new Set(['chapter'])]]) };
    expect(readDocumentSet(writeDocumentSet(set, options), options)).toEqual(set);
    expect(() => writeDocumentSet(set, { documentId: 'elsewhere' }))
      .toThrow(expect.objectContaining({ code: 'no-document', field: 'documents' }));
    expect(() => writeDocumentSet(set, { ...options, anchors: new Map([['garden', new Set<string>()]]) }))
      .toThrow(expect.objectContaining({ field: 'documents[0].entries.water' }));
  });
});
