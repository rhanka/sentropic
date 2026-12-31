import { expect, it } from 'vitest';
import { checkPortfolioRecord, type PortfolioRecord } from '../../src/workstation/portfolio/record.js';
import { placeSessions } from '../../src/workstation/portfolio/placement.js';

const ulid = (last: string) => `01ARZ3NDEKTSV4RRFFQ69G5FA${last}`;
const sid = (digit: string) => `n-${digit.repeat(32)}`;
const git = (digit: string) => `ws:${digit.repeat(64)}`;
const base = { portfolioId: ulid('A'), active: true, seats: [] };
const record: PortfolioRecord = { version: 1, revision: 1, namesAllowedAt: '2026-01-01T00:00:00.000Z',
  portfolios: [{ id: ulid('A'), name: 'Maps', order: 0 }, { id: ulid('B'), name: 'Games', order: 1 }],
  workspaces: [
    { ...base, id: ulid('1'), label: 'atlas', order: 0, folder: '/work/atlas', gitId: git('a'),
      seats: [{ role: 'CONDUCTOR', conversationId: 'talk-1' }, { role: 'CONTROL', conversationId: 'talk-2' }] },
    { ...base, id: ulid('2'), label: 'legend', order: 1, folder: '/work/atlas/legend', portfolioId: ulid('B') },
    { ...base, id: ulid('3'), label: 'twin', order: 2, folder: '/work/twin', gitId: git('b') },
    { ...base, id: ulid('4'), label: 'twin 2', order: 3, folder: '/work/twin2', gitId: git('b') },
  ] };
const atlas = { portfolioId: ulid('A'), portfolioName: 'Maps', portfolioOrder: 0, repoId: ulid('1'), repoOrder: 0, workspaceLabel: 'atlas' };

it('places a session by the longest enclosing folder, else by a git identity held once', () => {
  expect(checkPortfolioRecord(record)).not.toBeNull();
  const placed = placeSessions(record, [
    { sid: sid('1'), folder: '/work/atlas/.lanes/one', gitId: git('b') }, { sid: sid('2'), folder: '/work/atlas/legend/src' },
    { sid: sid('3'), folder: '/work/atlas-other' }, { sid: sid('4'), folder: '/moved/atlas', gitId: git('a') },
    { sid: sid('5'), folder: '/moved/twin', gitId: git('b') }, { sid: sid('6') },
  ]);
  expect(placed.get(sid('1'))).toEqual(atlas);
  expect(placed.get(sid('2'))).toMatchObject({ portfolioName: 'Games', repoId: ulid('2') });
  expect(placed.get(sid('4'))).toEqual(atlas);
  expect([...placed.keys()]).toEqual([sid('1'), sid('2'), sid('4')]);
});

it('uses the elected terminal and preserves the other roles and parents', () => {
  const placed = placeSessions(record, [
    { sid: sid('1'), folder: '/work/atlas', conversationId: 'talk-1', parentSid: sid('1') },
    { sid: sid('2'), folder: '/work/atlas', conversationId: 'talk-2', parentSid: sid('1') },
    { sid: sid('3'), folder: '/work/twin', conversationId: 'talk-1', parentSid: sid('9') },
    { sid: sid('4'), folder: '/work/atlas' },
  ], new Map([[sid('4'), { repoId: ulid('G'), conducts: true }]]));
  expect(placed.get(sid('1'))).toEqual(atlas);
  expect(placed.get(sid('2'))).toEqual({ ...atlas, role: 'control', parentSid: sid('1') });
  expect(placed.get(sid('3'))).toMatchObject({ repoId: ulid('3') });
  expect(placed.get(sid('3'))).not.toHaveProperty('parentSid');
  expect(placed.get(sid('4'))).toEqual({ ...atlas, role: 'conductor' });
});

it('groups shared rows outside the portfolio using their private repository reading', () => {
  const rows = ['1', '2', '3'].map(i => ({ sid: sid(i), folder: '/work/other' }));
  const seats = new Map([
    [sid('1'), { repoId: ulid('G'), conducts: true }],
    [sid('2'), { repoId: ulid('G'), conducts: false }],
    [sid('3'), { conducts: true }],
  ]);
  const placed = placeSessions(record, rows, seats);
  expect(placed.get(sid('1'))).toEqual({ repoId: ulid('G'), role: 'conductor' });
  expect(placed.get(sid('2'))).toEqual({ repoId: ulid('G') });
  expect(placed.get(sid('3'))).toEqual({ role: 'conductor' });
  expect(placeSessions({ ...record, namesAllowedAt: null }, rows, seats).size).toBe(0);
});

it('gives nothing without a record, without the yes, or above 200 rows', () => {
  const rows = Array.from({ length: 201 }, (_, i) => ({ sid: `n-${String(i).padStart(32, '0')}`, folder: '/work/atlas' }));
  expect(placeSessions(record, rows.slice(1)).size).toBe(200);
  for (const [value, facts] of [[null, rows.slice(1)], [undefined, rows.slice(1)], [{ ...record, namesAllowedAt: null }, rows.slice(1)], [record, rows]] as const) {
    expect(placeSessions(value, facts).size).toBe(0);
  }
});
