import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  mergeExchange, openLocalComments, planImport, readExchange, writeExchange, type ExchangeFile,
} from '../src/exchange/index.js';

const dir = new URL('./fixtures/exchange/', import.meta.url);
const text = (name: string) => readFileSync(new URL(name + '.yaml', dir), 'utf8');
const file = (name: string) => readExchange(text(name));
const unchecked = { changed: false, deleted: false, own: false, states: false };
const empty = (source: ExchangeFile): ExchangeFile => ({ format: source.format, output: 'full', document: source.document });

it.each(readdirSync(dir).filter(name => name.startsWith('pages-')))('preserves the Pages wire fixture %s', name => {
  const source = file(name.slice(0, -5));
  expect(readExchange(writeExchange(source))).toEqual(source);
});

it('imports the round-trip fixture without changing its five messages', () => {
  const name = 'pages-1-round-trip';
  const source = file(name);
  const local = openLocalComments({ storage: null, document: source.document });
  const plan = local.plan(text(name), null);
  expect(plan.added).toHaveLength(5);
  local.apply(plan, unchecked);
  expect(local.output('full', null)).toEqual(source);
});

it('matches the Pages export example when only new messages are accepted', () => {
  const source = file('pages-2-forged-before');
  const local = openLocalComments({ storage: null, document: source.document, initial: writeExchange(source) });
  const plan = local.plan(text('pages-2-forged-file'), null);
  expect(plan.added).toHaveLength(2);
  expect(plan.changed).toHaveLength(1);
  expect(plan.deleted).toHaveLength(1);
  expect(plan.states).toHaveLength(1);
  local.apply(plan, unchecked);
  expect(local.output('full', null)).toEqual(file('pages-2-forged-after'));
});

it('retains the deletion marker over the earlier Pages export', () => {
  const before = file('pages-3-deleted-here-before');
  const incoming = file('pages-3-deleted-here-file');
  expect(planImport(before, incoming, '', null)).toMatchObject({ added: [], same: 2 });
  expect(mergeExchange(before, incoming)).toEqual(before);
});

it('shows exactly the edit and deletion in the later Pages file', () => {
  const first = file('pages-4-later-file-first');
  const second = file('pages-4-later-file-second');
  expect(planImport(empty(first), first, '', null).added).toHaveLength(2);
  const plan = planImport(first, second, '', null);
  expect(plan.changed).toHaveLength(1);
  expect(plan.deleted).toHaveLength(1);
  expect(mergeExchange(first, second)).toEqual(second);
});

it('keeps the closed state when comparing the Pages reply with the saved thread', () => {
  const before = file('pages-5-closed-here-before');
  const incoming = file('pages-5-closed-here-file');
  expect(planImport(before, incoming, '', null)).toMatchObject({ same: 1, states: [] });
  expect(mergeExchange(before, incoming).threads![0].state).toBe('closed');
});

it('marks the Pages fixture whose question is missing from the edition', () => {
  const source = file('pages-6-no-place-here');
  const view = { ...source.document, version: source.document.version!, mark: 'open' as const, passage: () => null };
  expect(planImport(empty(source), source, '', view).lost).toEqual([source.threads![0].id]);
});

it('preserves the separate answer and imported messages at the exchange boundary', () => {
  const before = file('pages-7-imported-choice-before');
  const incoming = file('pages-7-imported-choice-file');
  expect(planImport(before, incoming, '', null).added).toHaveLength(2);
  expect(mergeExchange(before, incoming)).toEqual(file('pages-7-imported-choice-after'));
});
