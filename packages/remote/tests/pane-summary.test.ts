import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readSummary } from '../src/broker/pane-summary.ts';
import { SummaryWatch } from '../src/broker/summary-watch.ts';
import { Clock, terminal } from './fixtures/broker/scenario.ts';

const legacy = { name: 'Release', state: 'busy', lastLine: 'Checking' };
const now = 1_800_000_000_000;
const read = (fields: object) => readSummary({
  t: 'x-sx-summary', ch: 0, sid: 'one', shareRevision: 'a'.repeat(22), ...legacy, ...fields,
}, now)?.summary;
const window = { kind: 'five_hour', used: 42.5, reset: now + 60_000 };
const pane = {
  activity: 'waiting_human', loop: 'suspended', lastProgressAt: now, model: 'claude-opus-5-6[1m]', contextUsed: 0,
  quota: [window], messages: 0, gateway: 'idle', served: 'openai/gpt-5.4', jobs: { open: 0, attention: 2 }, seat: 1,
};

test('only the session display fields survive, including known zeroes and fractional quota usage', () => {
  assert.deepEqual(read({}), legacy);
  assert.deepEqual(read({ ...pane, path: '/private', prompt: 'private', grant: true,
    jobs: { ...pane.jobs, agent: 'private' }, quota: [{ ...window, account: 'private' }] }), { ...legacy, ...pane });
});

test('invalid optional fields disappear independently and do not invalidate the legacy record', () => {
  assert.deepEqual(read({ activity: 'permission', loop: 'paused', model: '/private/path', contextUsed: 1.5,
    messages: 4097, gateway: 'busy', served: 'gpt-5', jobs: { open: 1 }, seat: 0, quota: [window, window], lastProgressAt: now + 1 }), legacy);
  assert.deepEqual(read({ activity: 'unknown', messages: 4096, contextUsed: 101 }), { ...legacy, activity: 'unknown', messages: 4096 });
});

test('bad routing keys and malformed legacy records are ignored', () => {
  for (const bad of [{ ch: 1 }, { sid: ['one'] }, { sid: 's'.repeat(65) }, { shareRevision: 'short' }, { state: 'working' },
    { name: ' ' }, { name: 'a'.repeat(81) }, { lastLine: 'a\nb' }, { lastLine: 'a'.repeat(161) }]) assert.equal(read(bad), undefined);
});

test('the closed pane vocabularies round trip, with one word for questions and permissions', () => {
  for (const activity of ['working', 'waiting_human', 'waiting_background', 'idle', 'finished', 'unknown']) {
    assert.equal(read({ activity })?.activity, activity);
  }
  for (const loop of ['armed', 'suspended', 'none']) assert.equal(read({ loop })?.loop, loop);
  for (const gateway of ['off', 'idle', 'active', 'rate-limited', 'unavailable', 'unknown']) {
    assert.equal(read({ gateway })?.gateway, gateway);
  }
  for (const state of ['idle', 'busy', 'waiting', 'shell', 'unknown']) assert.equal(read({ state })?.state, state);
  for (const activity of ['stalled', 'stuck', 'question', 'permission', 'waiting_permission', ['working'], true]) {
    assert.deepEqual(read({ activity }), legacy);
  }
});

test('expired quota windows disappear independently, including at the reset time', () => {
  const expired = { kind: 'seven_day', used: 100, reset: now - 60_000 };
  const due = { kind: 'spend_limit', used: 0, reset: now };
  assert.deepEqual(read({ quota: [expired, window, due] }), { ...legacy, quota: [window] });
  assert.deepEqual(read({ quota: [expired, due] }), legacy);
});

test('measurements have exact bounds without replacing an unreadable count', () => {
  const quota = [window, { kind: 'seven_day', used: 100, reset: now + 1 }, { kind: 'spend_limit', used: 0, reset: 8.64e15 }];
  const maximum = { model: 'x'.repeat(64), contextUsed: 100, lastProgressAt: 8.64e15, messages: 4096,
    jobs: { open: 10_000, attention: 10_000 }, seat: 10_000, quota };
  assert.deepEqual(read(maximum), { ...legacy, ...maximum });
  const noJobs = { open: 0, attention: 0 };
  assert.deepEqual(read({ seat: 10_001, jobs: noJobs }), { ...legacy, jobs: noJobs });
  for (const jobs of [{ open: 10_001, attention: 0 }, { open: 0, attention: 10_001 }]) {
    assert.deepEqual(read({ seat: 1, jobs }), { ...legacy, seat: 1 });
  }
  for (const invalid of [[], [window, ...quota], [window, null], [{ ...window, used: 101 }], [{ ...window, used: '42' }],
    [{ ...window, kind: 'month' }], [{ ...window, reset: 0 }], [{ ...window, reset: 8.64e15 + 1 }]]) {
    assert.deepEqual(read({ quota: invalid }), legacy);
  }
  for (const value of [-1, 1.5, '0', null, true, Infinity, 2 ** 53]) {
    assert.deepEqual(read({ lastProgressAt: value, contextUsed: value, seat: value, messages: value, jobs: { open: 3, attention: value } }), legacy);
  }
});

test('a model label cannot carry a path or an account and a route in progress cannot claim a served model', () => {
  for (const model of ['x'.repeat(65), 'two words', 'private@sample.test', '../other', 'a/../b', 'C:/private', 'sk-test-key', ['x']]) {
    assert.deepEqual(read({ model, served: 'gpt-5', gateway: 'idle' }), { ...legacy, gateway: 'idle' });
    assert.equal(read({ ...pane, served: model })?.served, undefined);
  }
  assert.equal(read({ ...pane, gateway: 'active' })?.served, undefined);
  assert.equal(read({ ...pane, served: pane.model })?.served, undefined);
  assert.equal(read({ model: 'vendor/model:v2@latest' })?.model, 'vendor/model:v2@latest');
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
