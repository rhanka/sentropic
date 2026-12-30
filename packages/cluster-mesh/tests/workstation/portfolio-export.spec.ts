import { expect, it } from 'vitest';
import { exportPortfolios } from '../../src/workstation/portfolio/export.js';
import { importPortfolios } from '../../src/workstation/portfolio/import.js';
import type { PortfolioRecord } from '../../src/workstation/portfolio/record.js';
import type { SwarmList } from '../../src/workstation/portfolio/swarm-list.js';

const home = '/absent-home';
const list: SwarmList = { owner: { id: 'someone' }, portfolios: [
  { id: 'P0', title: 'Base', manager: 'm', workspaces: [{ project: 'tools', status: 'active' }] },
  { id: 'P1', title: 'P1 · Maps', scope: 's', workspaces: [
    { project: 'atlas/.lanes/one', status: 'active' }, { project: 'atlas', status: 'active', hrole: 'CONDUCTOR', convId: 'talk-1', mission: 'draw' },
    { project: 'atlas', status: 'inactive', note: 'twice' }, { project: 'legend', status: 'active', convId: 'talk-2', pinned: true }] },
  { id: 'P2', title: 'Games', workspaces: [{ project: 'chess', status: 'inactive', hrole: 'CONTROL', convId: 'talk-3' }] },
], relations: [{ from: 'atlas', to: 'P1' }, { from: 'chess', to: 'P2', kind: 'uses' }] };

async function filled() {
  const { record } = await importPortfolios(list, [], null, home);
  const portfolio = (name: string) => record.portfolios.find(item => item.name === name)!;
  const change = (label: string, more: object): PortfolioRecord =>
    ({ ...record, workspaces: record.workspaces.map(item => item.label === label ? { ...item, ...more } : item) });
  return { record, portfolio, change };
}

it('changes nothing when the record says the same', async () => {
  const { record } = await filled();
  expect(JSON.stringify(exportPortfolios(list, record, home).list)).toBe(JSON.stringify(list));
});

it('writes names, order, folders, states and roles, and keeps every other field', async () => {
  const { record, portfolio, change } = await filled();
  const maps = portfolio('Maps').id;
  const next = { ...change('chess', { portfolioId: maps, order: 0, active: true, seats: [] }),
    portfolios: record.portfolios.map(item => item.id === maps ? { ...item, name: 'Charts', order: 2 } : item.name === 'Games' ? { ...item, order: 1 } : item) };
  const out = exportPortfolios(list, next, home).list;
  expect(out.owner).toEqual(list.owner);
  expect(out.portfolios.map(({ id, title }) => [id, title])).toEqual([['P0', 'Base'], ['P1', 'Games'], ['P2', 'Charts']]);
  expect(out.relations).toEqual([{ from: 'atlas', to: 'P2' }, { from: 'chess', to: 'P1', kind: 'uses' }]);
  const [lane, atlas, twice, legend] = list.portfolios[1]!.workspaces;
  expect(out.portfolios[2]).toEqual({ id: 'P2', title: 'Charts', scope: 's',
    workspaces: [lane, { project: 'chess', status: 'active' }, atlas, twice, legend] });
  expect(out.portfolios[1]!.workspaces).toEqual([]);
});

it('writes a changed folder, a new seat, and portfolios created or removed', async () => {
  const { record, change } = await filled();
  const moved = change('atlas', { folder: '/absent-home/src/world', seats: [
    { role: 'CONTROL', conversationId: 'talk-8' }, { role: 'CONDUCTOR', conversationId: 'talk-9' }] });
  const next = { ...moved, workspaces: moved.workspaces.filter(item => item.label !== 'chess'),
    portfolios: [...record.portfolios.filter(item => item.name !== 'Games'), { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', name: 'New', order: 3 }] };
  const { list: out, notes } = exportPortfolios({ ...list, portfolios: [...list.portfolios.slice(0, 2), { ...list.portfolios[2]!, workspaces: [] }] }, next, home);
  expect(out.portfolios[1]!.workspaces[1]).toEqual({ project: 'world', status: 'active', hrole: 'CONDUCTOR', convId: 'talk-9', mission: 'draw' });
  expect(out.portfolios.map(({ id, title }) => [id, title])).toEqual([['P0', 'Base'], ['P1', 'P1 · Maps'], ['P2', 'New']]);
  expect(out.relations).toEqual([{ from: 'atlas', to: 'P1' }]);
  expect(notes).toEqual([expect.stringContaining('Only one role'), 'Removed from the list: Games']);
});
