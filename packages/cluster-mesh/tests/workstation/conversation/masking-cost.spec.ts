import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { ClaudeTurns } from '../../../src/workstation/conversation/claude-turns.js';
import { screened } from '../../../src/workstation/conversation/masking.js';
import { answer, SESSION, toolResult, toolUse, turnEnd, user } from './fixtures.js';

it('measures full translations in follower-sized batches and hostile screens without logging text', async () => {
  const rows = Array.from({ length: 400 }, (_, i) => [
    user('u' + i, 'Check the test folder and report any missing fixtures.'),
    toolUse('t' + i, 'call' + i, { command: 'list fixtures', nested: [{ token: 'orchid' }] }),
    toolResult('r' + i, 'call' + i, ('file.ts  234 lines  modified yesterday\n').repeat(120) + 'pwd=orchid'),
    answer('a' + i, ('We checked the fixture and its tests. 🌱\n').repeat(70) + 'Bearer orchid9'),
    turnEnd('e' + i),
  ]).flat().map((text, index) => ({ text, bytes: Buffer.byteLength(text), start: index, oversized: false }));
  const turns = new ClaudeTurns(SESSION);
  let worstBatchMs = 0;
  let events = 0;
  let masked = 0;
  const start = performance.now();
  for (let from = 0; from < rows.length; from += 32) {
    const batch = performance.now();
    for (const row of rows.slice(from, from + 32)) {
      const out = turns.read(row);
      events += out.length;
      if (JSON.stringify(out).includes('[masked]')) masked++;
    }
    worstBatchMs = Math.max(worstBatchMs, performance.now() - batch);
    await setImmediate();
  }
  const elapsedMs = performance.now() - start;
  const hostile = ['eyJ-'.repeat(24000), 'a:b@'.repeat(24000), 'token="'.repeat(74000)];
  const hostileMs = hostile.map(text => {
    const at = performance.now();
    const safe = screened(text);
    const ms = performance.now() - at;
    expect(safe !== text).toBe(true);
    return ms;
  });
  console.info({ inputBytes: rows.reduce((n, r) => n + r.bytes, 0), events, masked, elapsedMs, worstBatchMs, hostileMs });
  expect(events).toBe(2000);
  expect(masked).toBe(1200);
  expect(Math.max(worstBatchMs, ...hostileMs)).toBeLessThan(250);
});
