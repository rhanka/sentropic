import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runPortfolioCommand } from '../../src/workstation/portfolio/command.js';
import { readPortfolioRecord } from '../../src/workstation/portfolio/store.js';
import { temporaryFolder } from './conversation/fixtures.js';

function setup() {
  const env = { HOME: temporaryFolder() };
  mkdirSync(join(env.HOME, 'src', 'atlas'), { recursive: true });
  const file = (name: string, value: unknown) => { const path = join(env.HOME, name); writeFileSync(path, JSON.stringify(value)); return path; };
  const list = file('list.json', { portfolios: [{ id: 'P0', title: 'Maps', workspaces: [{ project: 'atlas', status: 'active' }] }] });
  const layout = file('layout.json', { kind: 'h2a.layout.portfolios', groups: [{ title: 'Maps', projects: ['atlas'] }] });
  let shown = '';
  const openTty = () => ({ flushTypeAhead: () => {}, write: (text: string) => { shown = text; }, readLine: async () => /exactly: (\S+)/.exec(shown)![1]! });
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runPortfolioCommand(argv, { env, openTty, out: line => out.push(line), err: line => err.push(line) });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  return { env, list, layout, run };
}

it('fills, allows, changes, exports and hides', async () => {
  const { env, list, layout, run } = setup();
  expect((await run('import', '--list', list, '--layout', layout)).out).toContain('Nothing was written');
  expect(readPortfolioRecord({ env })).toBeNull();
  expect((await run('import', '--list', list, '--layout', layout, '--write')).code).toBe(0);
  expect(await run('check', '--layout', layout)).toMatchObject({ code: 0, err: '' });
  expect((await run('names', 'on')).code).toBe(0);
  expect(await run('import', '--list', list, '--layout', layout, '--write')).toMatchObject({ code: 1, err: expect.stringContaining('is the source now') });
  expect(await run('rename', 'Maps', 'Charts')).toMatchObject({ code: 0, out: 'Saved, revision 3.' });
  expect(await run('check', '--layout', layout)).toMatchObject({ code: 1, err: expect.stringContaining('missing in h2a: Charts') });
  expect((await run('export', list)).code).toBe(0);
  expect(JSON.parse(readFileSync(list, 'utf8')).portfolios[0]).toMatchObject({ id: 'P0', title: 'Charts' });
  expect((await run('list')).out).toMatch(/shown since[^]*1\. Charts[^]*atlas/);
  expect((await run('names', 'off')).code).toBe(0);
  expect(JSON.parse((await run('list', '--json')).out)).toMatchObject({ revision: 4, namesAllowedAt: null });
});

it('never imports over later changes, also once the names are hidden again', async () => {
  const { env, list, layout, run } = setup();
  const load = (...more: string[]) => run('import', '--list', list, '--layout', layout, ...more);
  expect((await load('--write')).out).toContain('Saved, revision 1.');
  expect(await load('--write')).toMatchObject({ code: 0, out: expect.stringContaining('already says the same') });
  expect(readPortfolioRecord({ env })?.revision).toBe(1);
  for (const words of [['names', 'on'], ['label', 'atlas', 'World map'], ['role', 'World map', 'control', 'talk-1'], ['create', 'Games'], ['names', 'off']]) {
    expect((await run(...words)).code).toBe(0);
  }
  const kept = readPortfolioRecord({ env });
  expect(await load()).toMatchObject({ code: 0, out: expect.stringContaining('is refused') });
  expect(await load('--write')).toMatchObject({ code: 1, err: expect.stringContaining('The record is not empty') });
  expect(readPortfolioRecord({ env })).toEqual(kept);
});
