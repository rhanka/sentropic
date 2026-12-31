import { blockFields, readBlock, writeBlock } from './document-json.js';
import { validateDocuments, validateLanguages } from './reference-fields.js';
import type {
  DocumentSet, DocumentSetOptions, ReadReferenceEntry, ReadReferencePlace, ReadReferences,
  ReferencesBlock, ReferenceText,
} from './reference-types.js';
import { validateReferences } from './reference-validation.js';
import { EXCHANGE_LIMITS } from './types.js';
import { fail } from './validation.js';

const size = EXCHANGE_LIMITS.bytes;
const setFormat = 'document-set/1';

export function readReferences(block: string, language?: string): ReadReferences {
  const raw = validateReferences(readBlock(block, size));
  writeBlock(raw, size);
  const preferred = raw.languages?.findIndex(candidate => candidate === language) ?? 0;
  const index = Math.max(0, preferred);
  const local = (value: ReferenceText): string => typeof value === 'string' ? value : value[index];
  const documents = raw.documents.map(document => ({ ...document, name: local(document.name), title: local(document.title) }));
  const places: ReadReferencePlace[] = raw.places.map(({ anchor, label, document }) => ({
    anchor, ...(label === undefined ? {} : { label: local(label) }),
    ...(document === undefined ? {} : { document: documents[document] }),
  }));
  raw.places.forEach((place, i) => {
    if (place.in !== undefined) places[i].in = places[place.in];
  });
  const references: ReadReferenceEntry[] = raw.references.map(entry => ({
    id: entry.id, kind: entry.kind,
    ...(entry.title === undefined ? { title: places[entry.target!].label } : { title: local(entry.title) }),
    ...(entry.line === undefined ? {} : { line: local(entry.line) }),
    ...(entry.text === undefined ? {} : { text: local(entry.text) }),
    ...(entry.source === undefined ? {} : { source: {
      ...(entry.source.title === undefined ? {} : { title: local(entry.source.title) }),
      ...(entry.source.link === undefined ? {} : { link: entry.source.link }),
      ...(entry.source.page === undefined ? {} : { page: local(entry.source.page) }),
    } }),
    ...(entry.characteristics === undefined ? {} : {
      characteristics: entry.characteristics.map(({ name, value }) => ({ name: local(name), value: local(value) })),
    }),
    ...(entry.target === undefined ? {} : { target: places[entry.target] }),
    ...(entry.passages === undefined ? {} : { passages: entry.passages.map(position => places[position]) }),
  }));
  raw.references.forEach((entry, i) => {
    if (entry.type !== undefined) references[i].type = references[entry.type];
    if (entry.links !== undefined) references[i].links = entry.links.map(group => ({
      ...(group.word === undefined ? {} : { word: local(group.word) }),
      to: group.to.map(position => references[position]),
    }));
  });
  return {
    ...(raw.version === undefined ? {} : { version: raw.version }),
    ...(raw.languages ? { language: raw.languages[index] } : {}),
    documents, places, references,
  };
}

export function writeReferences(block: ReferencesBlock): string {
  return writeBlock(validateReferences(block), size);
}

function validateSet(value: unknown, options: DocumentSetOptions): DocumentSet {
  const root = blockFields(value, setFormat, ['documents']);
  const languages = options.languages ? validateLanguages(options.languages).length : 0;
  validateDocuments(root.documents, languages, true);
  const set = root as unknown as DocumentSet;
  if (options.documentId !== undefined && !set.documents.some(document => document.id === options.documentId))
    fail('documents', 'no-document');
  set.documents.forEach((document, index) => {
    const anchors = options.anchors?.get(document.id);
    if (!anchors || !document.entries) return;
    for (const [id, anchor] of Object.entries(document.entries)) {
      if (!anchors.has(anchor)) fail('documents[' + index + '].entries.' + id);
    }
  });
  return set;
}

export function readDocumentSet(block: string, options: DocumentSetOptions = {}): DocumentSet {
  const set = validateSet(readBlock(block, size), options);
  writeBlock(set, size);
  return set;
}

export function writeDocumentSet(set: DocumentSet, options: DocumentSetOptions = {}): string {
  return writeBlock(validateSet(set, options), size);
}
