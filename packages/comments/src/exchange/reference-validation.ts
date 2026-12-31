import { blockFields } from './document-json.js';
import { position, positions, sourceLink, translated, validateDocuments, validateLanguages } from './reference-fields.js';
import type { ReferencesBlock } from './reference-types.js';
import { anchor, fail, fields, list, once, stableId, string, type Fields } from './validation.js';

const keysByKind: Record<string, string[]> = {
  concept: ['line', 'text', 'type', 'characteristics', 'source', 'links'],
  citation: ['text', 'source'], image: ['line', 'text', 'source'], passage: ['line', 'text', 'source'],
};
const entryKeys = ['id', 'kind', 'title', 'target', 'passages'];
export const referenceFormat = 'document-references/1';

function validatePlaces(root: ReferencesBlock, languages: number): void {
  const places = list(root.places, 'places', 0, 20_000, 'too-many');
  for (const [index, item] of places.entries()) {
    const at = 'places[' + index + ']';
    const place = fields(item, at, ['anchor', 'label', 'document', 'in']);
    anchor(place.anchor, at + '.anchor');
    if ('label' in place) translated(place.label, at + '.label', languages, 200);
    if ('document' in place) position(place.document, at + '.document', root.documents.length);
    if ('in' in place) {
      position(place.in, at + '.in', places.length);
      if ('document' in place) fail(at + '.document');
    }
  }
  const seen = new Set<string>();
  for (const [index, place] of root.places.entries()) {
    const at = 'places[' + index + ']';
    const parent = place.in === undefined ? undefined : root.places[place.in];
    if (parent?.in !== undefined) fail(at + '.in');
    once(seen, JSON.stringify([parent?.document ?? place.document, place.anchor]), at + '.anchor');
  }
}

function validateSource(value: unknown, at: string, languages: number, citation: boolean): void {
  const source = fields(value, at, ['title', 'page', 'link']);
  if (citation || 'title' in source) translated(source.title, at + '.title', languages, 200);
  if ('page' in source) translated(source.page, at + '.page', languages, 40);
  if ('link' in source) sourceLink(source.link, at + '.link');
}

function validateConcept(entry: Fields, at: string, languages: number, count: number): void {
  if ('characteristics' in entry) {
    for (const [index, item] of list(entry.characteristics, at + '.characteristics', 1, 40).entries()) {
      const path = at + '.characteristics[' + index + ']';
      const trait = fields(item, path, ['name', 'value']);
      translated(trait.name, path + '.name', languages, 80);
      translated(trait.value, path + '.value', languages, 300);
    }
  }
  if ('type' in entry) position(entry.type, at + '.type', count);
  if (!('links' in entry)) return;
  const words = Array.from({ length: languages || 1 }, () => new Set<string>());
  let total = 0;
  for (const [index, item] of list(entry.links, at + '.links', 1, 60).entries()) {
    const path = at + '.links[' + index + ']';
    const group = fields(item, path, ['word', 'to']);
    const word = 'word' in group ? translated(group.word, path + '.word', languages, 60) : '';
    words.forEach((seen, i) => once(seen, (typeof word === 'string' ? word : word[i]).toLowerCase(), path + '.word'));
    total += positions(group.to, path + '.to', count, 2000).length;
    if (total > 2000) fail(path + '.to', 'too-many');
  }
}

function validateEntries(root: ReferencesBlock, languages: number): void {
  const entries = list(root.references, 'references', 0, 10_000, 'too-many');
  const ids = new Set<string>();
  let passages = 0;
  for (const [index, item] of entries.entries()) {
    const at = 'references[' + index + ']';
    const { kind } = fields(item, at, [...entryKeys, ...Object.values(keysByKind).flat()]);
    if (typeof kind !== 'string' || !Object.hasOwn(keysByKind, kind)) fail(at + '.kind');
    const entry = fields(item, at, [...entryKeys, ...keysByKind[kind]]);
    once(ids, stableId(entry.id, at + '.id').toLowerCase(), at + '.id');
    if (kind !== 'passage' || 'title' in entry) translated(entry.title, at + '.title', languages, 200);
    if ('line' in entry) translated(entry.line, at + '.line', languages, 200);
    if ('text' in entry) {
      if (kind === 'citation') string(entry.text, at + '.text', 2000);
      else translated(entry.text, at + '.text', languages, 2000, false);
    }
    if ('source' in entry) validateSource(entry.source, at + '.source', languages, kind === 'citation');
    if ('target' in entry || kind === 'image' || kind === 'passage') position(entry.target, at + '.target', root.places.length);
    if (kind === 'citation' && !('source' in entry) && !('target' in entry)) fail(at + '.source');
    if ('passages' in entry) {
      passages += positions(entry.passages, at + '.passages', root.places.length, 2000).length;
      if (passages > 100_000) fail(at + '.passages', 'too-many');
    }
    if (kind === 'concept') validateConcept(entry, at, languages, entries.length);
  }
}

function validateGraph(root: ReferencesBlock): void {
  const reached = new Set<number>();
  const conceptTargets = new Set<number>();
  const labelled = new Set<number>();
  for (const [index, entry] of root.references.entries()) {
    const at = 'references[' + index + ']';
    const visited = new Set([index]);
    for (let type = entry.type; type !== undefined; type = root.references[type].type) {
      if (visited.has(type) || visited.size === 3 || root.references[type].kind !== 'concept') fail(at + '.type');
      visited.add(type);
      reached.add(type);
    }
    for (const group of entry.links ?? []) {
      for (const type of group.to) {
        if (type === entry.type || root.references[type].kind !== 'concept') fail(at + '.links');
        reached.add(type);
      }
    }
    if (entry.target !== undefined) {
      if (entry.kind === 'concept') conceptTargets.add(entry.target);
      else labelled.add(entry.target);
      const place = root.places[entry.target];
      const document = place.document ?? (place.in === undefined ? undefined : root.places[place.in].document);
      if (entry.kind === 'image' && document !== undefined) fail(at + '.target');
    }
    for (const passage of entry.passages ?? []) labelled.add(passage);
  }
  for (const [index, entry] of root.references.entries()) {
    if (entry.passages || entry.kind === 'image') continue;
    const at = 'references[' + index + ']';
    if (entry.kind !== 'concept' || !reached.has(index)) fail(at + '.passages');
    for (const key of ['line', 'text', 'characteristics', 'links'] as const) {
      if (entry[key] !== undefined) fail(at + '.' + key, 'unknown-field');
    }
  }
  root.places.forEach((place, index) => {
    if (place.in !== undefined) labelled.add(place.in);
    if (place.in !== undefined && !place.label) fail('places[' + index + '].label');
  });
  root.places.forEach((place, index) => {
    if (!place.label && (!conceptTargets.has(index) || labelled.has(index))) fail('places[' + index + '].label');
  });
}

export function validateReferences(value: unknown): ReferencesBlock {
  const root = blockFields(value, referenceFormat, ['version', 'languages', 'documents', 'places', 'references']);
  const languages = 'languages' in root ? validateLanguages(root.languages).length : 0;
  if ('version' in root) string(root.version, 'version', 40, true);
  validateDocuments(root.documents, languages);
  const typed = root as unknown as ReferencesBlock;
  validatePlaces(typed, languages);
  validateEntries(typed, languages);
  validateGraph(typed);
  return typed;
}
