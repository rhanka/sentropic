import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { importPortfolios, sameContent } from '../../src/workstation/portfolio/import.js';
import { checkPortfolioRecord } from '../../src/workstation/portfolio/record.js';
import type { SwarmList } from '../../src/workstation/portfolio/swarm-list.js';
import { temporaryFolder } from './conversation/fixtures.js';

const MAPS = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

function setup() {
  const home = realpathSync(temporaryFolder());
  for (const name of ['atlas/.lanes/one', 'legend', 'chess']) mkdirSync(join(home, 'src', name), { recursive: true });
  symlinkSync(join(home, 'src', 'legend'), join(home, 'src', 'legend-link'));
  const list: SwarmList = { portfolios: [
    { id: 'P1', title: 'Games', workspaces: [{ project: 'chess', status: 'inactive', convId: 'talk-3' }, { project: 'atlas', status: 'inactive' }] },
    { id: 'P0', title: 'P0 · Maps', mission: 'kept elsewhere', workspaces: [
      { project: 'atlas', status: 'active', hrole: 'CONTROL', convId: 'talk-1' }, { project: 'atlas/.lanes/one', status: 'active' },
      { project: 'legend-link', status: 'active', hrole: 'CONDUCTOR', convId: 'talk-2' }, { project: 'lost', status: 'active' }] },
    { id: 'P2', title: 'bad\nname', workspaces: [{ project: 'other', status: 'active' }] },
  ] };
  return { home, list, src: join(home, 'src') };
}

it('fills the record with the order, the folders and the seats of the list', async () => {
  const { home, list, src } = setup();
  const { record, notes } = await importPortfolios(list, [{ id: MAPS, title: 'Maps', projects: [] }], null, home);
  expect(checkPortfolioRecord(record)).toEqual(record);
  expect(record).toMatchObject({ revision: 0, namesAllowedAt: null, portfolios: [{ name: 'Games', order: 1 }, { id: MAPS, name: 'Maps', order: 0 }] });
  const games = record.portfolios[0]!.id;
  expect(record.workspaces.map(({ id, ...item }) => item)).toEqual([
    { portfolioId: games, label: 'chess', order: 0, active: false, folder: join(src, 'chess'), seats: [] },
    { portfolioId: MAPS, label: 'atlas', order: 0, active: true, folder: join(src, 'atlas'), seats: [{ role: 'CONTROL', conversationId: 'talk-1' }] },
    { portfolioId: MAPS, label: 'legend', order: 2, active: true, folder: join(src, 'legend'), seats: [{ role: 'CONDUCTOR', conversationId: 'talk-2' }] },
    { portfolioId: MAPS, label: 'lost', order: 3, active: true, folder: join(src, 'lost'), seats: [] },
  ]);
  for (const text of ['No seat made', 'Listed twice', 'Lane or worktree', 'Folder not found', 'title is not valid']) {
    expect(notes.filter(note => note.includes(text))).toHaveLength(1);
  }
});

it('compares the content, not the revision or the place in the file', async () => {
  const { home, list } = setup();
  const { record } = await importPortfolios(list, [], null, home);
  const { gitId: _none, seats, ...rest } = record.workspaces[0]!;
  const moved = { ...record, revision: 9, namesAllowedAt: '2026-12-29T00:00:00.000Z', portfolios: [...record.portfolios].reverse(),
    workspaces: [...record.workspaces.slice(1), { seats, ...rest }] };
  expect(sameContent(record, moved)).toBe(true);
  for (const more of [{ label: 'other' }, { order: 7 }, { active: true }, { seats: [{ role: 'CONTROL' as const, conversationId: 'talk-9' }] }]) {
    expect(sameContent(record, { ...record, workspaces: [{ ...record.workspaces[0]!, ...more }, ...record.workspaces.slice(1)] })).toBe(false);
  }
  expect(sameContent(record, { ...record, workspaces: record.workspaces.slice(1) })).toBe(false);
});

it('leaves out a title and a repository named like an identifier', async () => {
  const { home } = setup();
  const list: SwarmList = { portfolios: [{ id: 'P0', title: MAPS, workspaces: [] },
    { id: 'P1', title: 'Games', workspaces: [{ project: 'chess', status: 'active' }, { project: MAPS, status: 'active' }] }] };
  const { record, notes } = await importPortfolios(list, [], null, home);
  expect([record.portfolios.map(item => item.name), record.workspaces.map(item => item.label)]).toEqual([['Games'], ['chess']]);
  expect(notes.join('\n')).toMatch(/title is not valid[^]*its name is not valid/);
});

it('keeps the identifiers when it is repeated', async () => {
  const { home, list } = setup();
  const first = (await importPortfolios(list, [], null, home)).record;
  const current = { ...first, revision: 4, workspaces: first.workspaces.map(item => ({ ...item, label: `${item.label} 2` })) };
  expect((await importPortfolios(list, [], current, home)).record).toEqual(current);
  const later = (await importPortfolios(list, [{ id: MAPS, title: 'Maps', projects: [] }], current, home)).record;
  expect(later.portfolios.map(item => item.id)).toEqual([first.portfolios[0]!.id, MAPS]);
  expect(later.workspaces.map(item => item.id)).toEqual(first.workspaces.map(item => item.id));
});
