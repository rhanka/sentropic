import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { SeatRanks } from '../../../src/workstation/conversation/pane-seat.js';
import { shared, until } from './broker.js';
import { temporaryFolder, user } from './fixtures.js';

it('groups directory aliases, separates homes and starts a fresh sequence per process', async () => {
  const home = temporaryFolder();
  const other = temporaryFolder();
  const alias = join(other, 'PRIVATE');
  symlinkSync(home, alias);
  const ranks = new SeatRanks();
  expect(await ranks.rank(join(home, 'missing'))).toBeUndefined();
  expect(await ranks.rank(home)).toBe(1);
  expect(await ranks.rank(other)).toBe(2);
  expect(await ranks.rank(alias)).toBe(1);
  expect(await new SeatRanks().rank(other)).toBe(1);
});

it.each([true, false])('publishes a rank only with consent %s and a direct session home', async agreed => {
  const { claude, broker } = await shared(agreed);
  const path = join(claude.proc, String(claude.pid), 'environ');
  const env = (extra: string) => writeFileSync(path, 'HOME=' + claude.env.HOME + '\0' + extra + '\0');
  const last = () => broker.of('x-sx-summary').at(-1);
  env('');
  if (!agreed) {
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(last()).toBeUndefined();
    return;
  }
  await until(() => !!last()?.seat);
  const rank = last()?.seat;
  expect(Number.isSafeInteger(rank)).toBe(true);
  expect(JSON.stringify(last())).not.toContain(claude.env.HOME);
  for (const override of ['ANTHROPIC_BASE_URL=http://localhost', 'ANTHROPIC_API_KEY=PRIVATE',
    'ANTHROPIC_AUTH_TOKEN=PRIVATE', 'CLAUDE_CODE_OAUTH_TOKEN=PRIVATE', 'HOME=/PRIVATE']) {
    env(override);
    await until(() => last()?.seat === undefined);
    env('CLAUDE_CONFIG_DIR=' + join(claude.env.HOME, '.claude'));
    await until(() => last()?.seat === rank);
    expect(JSON.stringify(last())).not.toContain('PRIVATE');
  }
});

it('withdraws the quota and rank together when a key replaces the direct binding', async () => {
  const { claude, broker } = await shared(true);
  const path = join(claude.proc, String(claude.pid), 'environ');
  const home = 'HOME=' + claude.env.HOME + '\0';
  writeFileSync(path, home);
  claude.append(JSON.stringify({ ...JSON.parse(user('x', '')), type: 'assistant', error: 'rate_limit',
    isApiErrorMessage: true, message: { role: 'assistant', content: [] },
    quotaLimits: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Date.now() / 1000 + 600 } }) + '\n');
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => !!last()?.seat && !!last()?.quota);
  writeFileSync(path, home + 'ANTHROPIC_API_KEY=PRIVATE\0');
  await until(() => !!last() && !last()?.seat && !last()?.quota);
});
