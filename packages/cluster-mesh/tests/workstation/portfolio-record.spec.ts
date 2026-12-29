import { expect, it } from 'vitest';
import { checkPortfolioRecord, isDisplayName, parsePortfolioRecord } from '../../src/workstation/portfolio/record.js';

const P = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const W = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const workspace = { id: W, portfolioId: P, label: 'atlas', order: 0, active: true, folder: '/work/atlas',
  gitId: `ws:${'a'.repeat(64)}`, seats: [{ role: 'CONDUCTOR', conversationId: 'conversation-1' }] };
const portfolio = { id: P, name: 'Maps', order: 0 };
const record = { version: 1, revision: 3, namesAllowedAt: null, portfolios: [portfolio], workspaces: [workspace] };

it('reads a valid record and refuses the whole record for one bad field', () => {
  expect(parsePortfolioRecord(JSON.stringify(record))).toEqual(record);
  const item = (change: object) => ({ ...record, workspaces: [{ ...workspace, ...change }] });
  for (const bad of [null, [], { ...record, version: 2 }, { ...record, extra: 1 }, { ...record, revision: -1 },
    { ...record, namesAllowedAt: 'never' }, { ...record, namesAllowedAt: 1 }, { ...record, portfolios: [] },
    { ...record, portfolios: [{ ...portfolio, order: 1000 }] }, { ...record, portfolios: [{ ...portfolio, id: 'P1' }] },
    { ...record, workspaces: [workspace, { ...workspace, id: '01ARZ3NDEKTSV4RRFFQ69G5FAX' }] },
    item({ folder: 'atlas' }), item({ folder: '/work/../atlas' }), item({ folder: '/' }), item({ gitId: 'ws:1' }), item({ gitId: null }),
    item({ seats: [{ role: 'BOSS', conversationId: 'conversation-1' }] }), item({ label: '' }), item({ active: 1 }),
    item({ seats: [workspace.seats[0], workspace.seats[0]] })]) expect(checkPortfolioRecord(bad)).toBeNull();
  for (const raw of ['', '{', 'x'.repeat(300_000)]) expect(parsePortfolioRecord(raw)).toBeNull();
});

it('accepts one visible line of at most 64 bytes, also once escaped', () => {
  for (const good of ['a', 'é'.repeat(32), 'Été · 2']) expect(isDisplayName(good)).toBe(true);
  for (const bad of ['', ' a', 'a\nb', 'a\u202eb', 'a\u200bb', 'a\u2028b', '\ud800', 'é'.repeat(33), '"'.repeat(33), 7]) {
    expect(isDisplayName(bad)).toBe(false);
  }
});
