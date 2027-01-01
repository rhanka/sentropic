import { expect, it } from 'vitest';
import {
  readDocumentSet, readReferences, writeDocumentSet, writeReferences, type DocumentSet, type ReferencesBlock,
} from '../src/exchange/index.js';

const block = (): ReferencesBlock => ({
  format: 'document-references/1', languages: ['fr', 'en'],
  documents: [{ id: 'garden', name: 'Garden', title: 'Garden notebook' }],
  places: [{ anchor: 'section', label: 'Section' }, { anchor: 'paragraph', label: 'Paragraph', in: 0 }],
  references: [
    { id: 'water', kind: 'concept', title: ['Eau', 'Water'], passages: [1] },
    { id: 'rain', kind: 'concept', title: ['Pluie', 'Rain'], passages: [0] },
  ],
});

const cases: [string, (value: ReferencesBlock) => void, string, string?][] = [
  ['format', value => Object.assign(value, { format: 'document-references/2' }), 'format', 'unknown-version'],
  ['unknown field', value => Object.assign(value, { author: 'Reader' }), 'author', 'unknown-field'],
  ['field from another kind', value => { value.references[0].kind = 'citation'; value.references[0].type = 1; },
    'references[0].type', 'unknown-field'],
  ['long label', value => { value.places[0].label = '🌱'.repeat(201); }, 'places[0].label'],
  ['hidden character', value => { value.references[0].title = 'Wa\u202eter'; }, 'references[0].title'],
  ['case-insensitive id', value => { value.references[1].id = 'WATER'; }, 'references[1].id', 'duplicate'],
  ['repeated place', value => { value.places[1].anchor = 'section'; }, 'places[1].anchor', 'duplicate'],
  ['repeated relation word', value => {
    value.references[0].links = [{ word: ['vers', 'to'], to: [1] }, { word: ['Vers', 'toward'], to: [1] }];
  }, 'references[0].links[1].word', 'duplicate'],
  ['position outside the list', value => { value.references[0].passages = [2]; }, 'references[0].passages[0]'],
  ['repeated position', value => { value.references[0].passages = [1, 1]; }, 'references[0].passages[1]', 'duplicate'],
  ['wrong translation width', value => { value.references[0].title = ['Water']; }, 'references[0].title'],
  ['repeated language', value => { value.languages = ['fr', 'fr']; }, 'languages[1]', 'duplicate'],
  ['nested place chain', value => { value.places.push({ anchor: 'detail', label: 'Detail', in: 1 }); }, 'places[2].in'],
  ['unreferenced name', value => { delete value.references[0].passages; }, 'references[0].passages'],
  ['name with detail', value => {
    value.references[1].type = 0; delete value.references[0].passages; value.references[0].line = 'A detail';
  }, 'references[0].line', 'unknown-field'],
  ['type also used as a relation', value => {
    value.references[0].type = 1; value.references[0].links = [{ to: [1] }];
  }, 'references[0].links'],
  ['citation without a source or target', value => { value.references[0].kind = 'citation'; }, 'references[0].source'],
  ['image without a target', value => { value.references[0].kind = 'image'; }, 'references[0].target'],
  ['image in another document', value => {
    value.places[0].document = 0; value.references[0].kind = 'image'; value.references[0].target = 1;
  }, 'references[0].target'],
  ['passage without a label', value => { delete value.places[1].label; }, 'places[1].label'],
  ['address without a page id', value => { value.documents[0].address = 'https://pages.example/garden'; },
    'documents[0].address'],
  ['file outside the volume directory', value => { value.documents[0].file = 'notebooks/garden.html'; }, 'documents[0].file'],
];

it.each(cases)('refuses the same reference error in reader and writer (%s)', (_case, alter, path, code = 'invalid') => {
  const value = block();
  alter(value);
  for (const operation of [() => writeReferences(value), () => readReferences(JSON.stringify(value))])
    expect(operation).toThrow(expect.objectContaining({ code, path }));
});

const documentSet = (): DocumentSet => ({ format: 'document-set/1', documents: [
  { id: 'garden', name: ['Jardin', 'Garden'], title: 'Notebook', file: 'garden.html', entries: { water: 'well' },
    address: 'https://pages.example/p/a3b7c832-f04b-44b8-8ca3-99897fb568e9' },
  { id: 'shed', name: ['Abri', 'Shed'], title: 'Shed', file: 'shed.html',
    address: 'https://pages.example/p/cc898b4f-3f7a-48b2-997d-d90b6f9bb336' },
] });

const setCases: [(value: DocumentSet) => void, string, string][] = [
  [value => { value.documents[1].id = 'GARDEN'; }, 'documents[1].id', 'duplicate'],
  [value => { value.documents[1].name = ['JARDIN', 'Shed']; }, 'documents[1].name', 'duplicate'],
  [value => { value.documents[1].address = value.documents[0].address; }, 'documents[1].address', 'duplicate'],
  [value => { value.documents[1].address = value.documents[1].address!.replace('pages.example', 'garden.example'); },
    'documents[1].address', 'invalid'],
  [value => { value.documents[1].file = 'GARDEN.html'; }, 'documents[1].file', 'duplicate'],
  [value => { value.documents[1].entries = { Water: 'tank' }; }, 'documents[1].entries.Water', 'duplicate'],
];

it.each(setCases)('refuses the same document-set error in reader and writer (%#)', (alter, path, code) => {
  const value = documentSet();
  alter(value);
  for (const operation of [() => writeDocumentSet(value), () => readDocumentSet(JSON.stringify(value))])
    expect(operation).toThrow(expect.objectContaining({ code, path }));
});
