import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readSummary } from '../src/broker/pane-summary.ts';
import { SummaryWatch } from '../src/broker/summary-watch.ts';
import { Clock, terminal } from './fixtures/broker/scenario.ts';

const legacy = { name: 'Release', state: 'busy', lastLine: 'Checking' };
const read = (fields: object) => readSummary({ t: 'x-sx-summary', ch: 0, sid: 'one', shareRevision: 'a'.repeat(22), ...legacy, ...fields })?.summary;
const reset = 1_800_000_000_000;
const window = { kind: 'five_hour', used: 42.5, reset };
const pane = {
  activity: 'waiting_human', loop: 'suspended', lastProgressAt: reset, model: 'claude-opus-5-6[1m]', contextUsed: 0,
  quota: [window], messages: 0, gateway: 'idle', served: 'openai/gpt-5.4', jobs: { open: 0, attention: 2 }, seat: 1,
};

test('only the session display fields survive, including known zeroes and fractional quota usage', () => {
  assert.deepEqual(read({}), legacy);
  assert.deepEqual(read({ ...pane, path: '/private', prompt: 'private', grant: true,
    jobs: { ...pane.jobs, agent: 'private' }, quota: [{ ...window, account: 'private' }] }), { ...legacy, ...pane });
});

test('invalid optional fields disappear independently and do not invalidate the legacy record', () => {
  assert.deepEqual(read({ activity: 'permission', loop: 'paused', model: '/private/path', contextUsed: 1.5,
    messages: 4097, gateway: 'busy', served: 'gpt-5', jobs: { open: 1 }, seat: 0, quota: [window, window], lastProgressAt: reset + 1 }), legacy);
  assert.deepEqual(read({ activity: 'unknown', messages: 4096, contextUsed: 101 }), { ...legacy, activity: 'unknown', messages: 4096 });
});

test('bad routing keys and malformed legacy records are ignored', () => {
  for (const bad of [{ ch: 1 }, { sid: ['one'] }, { sid: 's'.repeat(65) }, { shareRevision: 'short' }, { state: 'working' },
    { name: ' ' }, { name: 'a'.repeat(81) }, { lastLine: 'a\nb' }, { lastLine: 'a'.repeat(161) }]) assert.equal(read(bad), undefined);
});

test('an early summary needs its exact checked row, and only a successful recheck unfreezes changes', () => {
  const watch = new SummaryWatch(new Clock(), () => {});
  const row = { ...terminal, shareRevision: 'a'.repeat(22), operable: true, workStatus: 'working' };
  const notice = { t: 'x-sx-summary', ch: 0, sid: row.sid, shareRevision: row.shareRevision, ...legacy, ...pane } as const;
  watch.receive(notice);
  watch.checking([row]);
  assert.equal(watch.get(row), undefined);
  watch.checked([row]);
  assert.deepEqual(watch.get(row), { ...legacy, ...pane });
  assert.equal(watch.get({ ...row }), undefined);
  watch.checking([row]);
  watch.receive({ ...notice, contextUsed: 81 });
  watch.checked([row], new Map([[row.sid, 10_000]]));
  assert.equal(watch.get(row)?.contextUsed, 0);
  watch.checking([row]);
  watch.checked([row]);
  assert.equal(watch.get(row)?.contextUsed, 81);
  watch.checking([{ ...row, incarnation: 'replacement' }]);
  assert.equal(watch.get(row), undefined);
});
