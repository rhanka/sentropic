import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, it } from 'vitest';
import { runPortfolioCommand } from '../../src/workstation/portfolio/command.js';
import { portfolioRecordPath } from '../../src/workstation/portfolio/store.js';
import { temporaryFolder } from './conversation/fixtures.js';

function setup() {
  const env = { HOME: temporaryFolder() };
  const run = async (...argv: string[]) => {
    const err: string[] = [];
    const openTty = () => { throw new Error('ENXIO'); };
    return { code: await runPortfolioCommand(argv, { env, openTty, out: () => {}, err: line => err.push(line) }), err: err.join('\n') };
  };
  return { env, run };
}

it('does not say yes without a terminal', async () => {
  const { run } = setup();
  expect((await run('create', 'Maps')).code).toBe(0);
  expect(await run('names', 'on')).toMatchObject({ code: 1, err: expect.stringContaining('Only the owner') });
});

it('refuses unknown words and an unreadable record', async () => {
  const { env, run } = setup();
  for (const argv of [[], ['toString'], ['create'], ['create', 'a', 'b'], ['names'], ['list', '--all'], ['import', '--write']]) {
    expect(await run(...argv)).toMatchObject({ code: 2, err: expect.stringContaining('Usage') });
  }
  expect(await run('export', 'none.json')).toMatchObject({ code: 1, err: expect.stringContaining('no portfolio') });
  const path = portfolioRecordPath({ env });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '{}');
  for (const argv of [['list'], ['create', 'Maps'], ['names', 'off']]) {
    expect(await run(...argv)).toMatchObject({ code: 1, err: expect.stringContaining('unreadable') });
  }
  expect(readFileSync(path, 'utf8')).toBe('{}');
});
