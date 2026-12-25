import { setImmediate } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { ClaudeTurns } from '../../../src/workstation/conversation/claude-turns.js';
import { screened } from '../../../src/workstation/conversation/masking.js';
import { MAX_LINE_BYTES, identifyFile } from '../../../src/workstation/conversation/transcript-file.js';
import { readPage } from '../../../src/workstation/conversation/snapshot.js';
import { answer, fakeClaude, SESSION, toolResult, toolUse, turnEnd, user } from './fixtures.js';

it('screens all 5,000 JSON entries before any cut and yields while walking them', async () => {
  const rows = Array.from({ length: 5000 }, (_, index) => ({
    file: 'file-' + index, note: 'a'.repeat(100), index, password: 'violet meadow', command: 'curl -u user:violet url',
  }));
  const json = JSON.stringify(rows);
  const text = answer('a', json);
  const task = new ClaudeTurns(SESSION);
  let yields = 0;
  const start = performance.now();
  const work = task.readAsync({ text, bytes: Buffer.byteLength(text), start: 0, oversized: false });
  let done = false;
  void work.then(() => { done = true; });
  while (!done) { await setImmediate(); yields++; }
  const events = await work;
  const elapsedMs = performance.now() - start;
  const safe = events.map(e => e.kind === 'content_delta' ? e.data.delta : '').join('');
  console.info({ inputBytes: Buffer.byteLength(json), elapsedMs, yields, records: events.length });
  expect(yields).toBeGreaterThan(2);
  expect(JSON.parse(safe)).toEqual(rows.map(row => ({ ...row, password: '[masked]', command: 'curl -u [masked] url' })));
  const fake = fakeClaude([user('u', 'go'), toolUse('c', 'id', {}), toolResult('r', 'id', json)]);
  const page = await readPage((await identifyFile(fake.path))!, SESSION);
  const last = page?.events.at(-1);
  expect(last?.kind === 'tool_call_result' && last.data.output).toContain('file-0');
  expect(last?.data).toMatchObject({ truncated: true, originalBytes: Buffer.byteLength(safe) });
  expect(JSON.stringify(page?.events)).not.toContain('violet');
  const clean = JSON.stringify(rows.map(({ file, index, note }) => ({ file, index, note })));
  expect(screened(clean) === clean).toBe(true);
});

it('accepts wide objects, depth 40 and long text but rejects an over-budget byte count', () => {
  const large = JSON.stringify(Object.fromEntries(Array.from({ length: 3000 }, (_, i) => ['file' + i, i])));
  expect(screened(large)).toBe(large);
  const nested = '['.repeat(40) + '{"token":"lilac"}' + ']'.repeat(40);
  expect(screened(nested)).toBe(nested.replace('lilac', '[masked]'));
  const file = 'z'.repeat(700000);
  expect(screened(file)).toBe(file);
  expect(screened('🌱'.repeat(MAX_LINE_BYTES / 4 + 1))).toBe('[hidden: message too large]');
  expect(screened('['.repeat(200) + '1' + ']'.repeat(200))).toBe('[hidden: screening limit]');
});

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
