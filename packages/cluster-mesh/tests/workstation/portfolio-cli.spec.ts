import { statSync } from 'node:fs';
import { expect, it } from 'vitest';
import { runLocalCli } from '../../src/workstation/local/cli.js';
import { runPortfolioCommand } from '../../src/workstation/portfolio/index.js';
import { portfolioRecordPath } from '../../src/workstation/portfolio/store.js';
import { temporaryFolder } from './conversation/fixtures.js';

function setup() {
  const env = { HOME: temporaryFolder() };
  const run = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runLocalCli(argv, { env, out: line => { out.push(line); }, err: line => { err.push(line); } });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  return { env, run };
}

it('hands the words, the output and the exit code of `portfolio` over, without the service', async () => {
  const { env, run } = setup();
  expect(await run('portfolio', 'create', 'Garden tools')).toEqual({ code: 0, out: 'Saved, revision 1.', err: '' });
  expect(statSync(portfolioRecordPath({ env })).mode & 0o777).toBe(0o600);
  const { code, out } = await run('portfolio', 'list', '--json');
  expect([code, JSON.parse(out)]).toMatchObject([0, { revision: 1, namesAllowedAt: null, portfolios: [{ name: 'Garden tools', order: 0 }] }]);
  expect(await run('portfolio', 'rename', 'Orchard', 'Fields')).toMatchObject({ code: 1, out: '', err: expect.stringMatching(/^Failed: /) });
  for (const words of [[], ['other'], ['names', 'maybe']]) {
    expect(await run('portfolio', ...words)).toMatchObject({ code: 2, out: '', err: expect.stringMatching(/^Usage: cluster-mesh portfolio/) });
  }
});

it('is named by the usage of the command line, and answers the same from the public entry', async () => {
  const { env, run } = setup();
  expect(await run('portfolios')).toMatchObject({ code: 2, err: expect.stringContaining('\n  portfolio <command> ') });
  await run('portfolio', 'create', 'Maps');
  const lines: string[] = [];
  const io = { env, out: (line: string) => { lines.push(line); }, err: (line: string) => { lines.push(line); } };
  expect(await runPortfolioCommand(['list'], io)).toBe(0);
  expect(lines.join('\n')).toBe((await run('portfolio', 'list')).out);
});
