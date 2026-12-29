import { mkdirSync, realpathSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import * as identity from '../../src/workstation/local/h2a/runtime/identity/workspace-id.js';
import { checkPortfolios } from '../../src/workstation/portfolio/check.js';
import { importPortfolios } from '../../src/workstation/portfolio/import.js';
import { temporaryFolder } from './conversation/fixtures.js';

const layout = [{ title: 'Maps', open: true, projects: ['atlas', 'atlas/.lanes/one'] },
  { title: 'P1 · Games', open: true, projects: ['chess'] }, { title: 'Closed', open: false, projects: ['old'] }];

async function setup() {
  const home = realpathSync(temporaryFolder());
  for (const name of ['atlas', 'chess', 'old']) mkdirSync(join(home, 'src', name, '.git'), { recursive: true });
  vi.spyOn(identity, 'durableWorkspaceIdAsync').mockImplementation(async folder =>
    `ws:${(folder.endsWith('chess') ? 'c' : folder.endsWith('old') ? 'd' : 'a').repeat(64)}`);
  const { record } = await importPortfolios({ portfolios: [
    { title: 'Maps', workspaces: [{ project: 'atlas', status: 'active', hrole: 'CONDUCTOR', convId: 'talk-1' }] },
    { title: 'Games', workspaces: [{ project: 'chess', status: 'active' }, { project: 'old', status: 'inactive', hrole: 'CONTROL', convId: 'talk-2' }] },
  ] }, [], null, home);
  return { home, record };
}

it('finds no difference in equal lists, and lists the roles without an open conversation', async () => {
  const { home, record } = await setup();
  expect(await checkPortfolios(record, layout, home, new Set(['talk-1']))).toEqual({ differences: [], notes: ['Portfolio only in h2a: Closed'] });
  expect((await checkPortfolios(record, layout, home, new Set(['talk-2']))).notes).toEqual([
    'Portfolio only in h2a: Closed', 'No open conversation for CONDUCTOR of atlas', 'Inactive repository with an open conversation: old']);
  expect((await checkPortfolios(record, layout, home)).notes[1]).toContain('unknown here');
});

it('reports titles, order, folders and a renamed folder', async () => {
  const { home, record } = await setup();
  const [maps, games] = layout;
  const differences = async (groups: typeof layout) => (await checkPortfolios(record, groups, home)).differences;
  expect(await differences([games!, maps!])).toEqual([expect.stringContaining('Order in h2a: Games, Maps')]);
  expect(await differences([{ ...maps!, projects: ['chess'] }, { title: 'Play', open: true, projects: [] }])).toEqual([
    'Repository missing in h2a under Maps: atlas', 'Repository only in h2a under Maps: chess',
    'Portfolio missing in h2a: Games', 'Portfolio only in h2a: Play']);
  renameSync(join(home, 'src', 'atlas'), join(home, 'src', 'world'));
  expect(await differences(layout)).toEqual([expect.stringContaining(`portfolio folder ${record.workspaces[0]!.id} "${join(home, 'src', 'world')}"`)]);
});
