import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionRow, SessionSummary } from '../src/ui/catalogue/naming.ts';
import { measured, modelName } from '../src/ui/catalogue/status.ts';

const reset = 1_800_000_000_000;
const five = { kind: 'five_hour', used: 42.5, reset };
const seven = { kind: 'seven_day', used: 57, reset };
const spend = { kind: 'spend_limit', used: 0, reset };
const read = (summary?: SessionSummary, declared?: string) => measured({ summary }, declared);
const nothing = { activity: 'unknown', loop: undefined, progress: undefined, model: undefined, context: undefined, quota: undefined };

test('what is absent says nothing: no zero, no whole and no older figure', () => {
  for (const summary of [undefined, {}, { name: 'Revue', lastLine: 'Fait' }, null, 'text', 7]) {
    assert.deepEqual(read(summary as SessionSummary | undefined), nothing, JSON.stringify(summary));
  }
});

test('a whole record is read, and gives what is left', () => {
  const summary = { activity: 'working', loop: 'armed', lastProgressAt: reset, model: 'claude-opus-5-6', contextUsed: 38, quota: [seven, five] };
  assert.deepEqual(read(summary), {
    activity: 'working', loop: 'armed', progress: reset, model: 'Opus 5.6', context: 62,
    quota: [{ kind: 'five_hour', left: 57, reset }, { kind: 'seven_day', left: 43, reset }],
  });
});

test('a wrong field drops that field, and the others stay', () => {
  const summary = { activity: 'idle', loop: 'suspended', lastProgressAt: reset, model: 'claude-opus-5-6', contextUsed: 38, quota: [five] };
  const whole = read(summary);
  const wrong = {
    activity: [undefined, null, 'WORKING', 'compacting', '', 3, {}],
    loop: [null, 'paused', true, ''],
    lastProgressAt: [null, 0, -1, 1.5, NaN, Infinity, '1800000000000', 8.64e15 + 1],
    model: [null, '', 'x'.repeat(65), 'claude opus', 'opus\n', '<b>', 'modèle', 5],
    contextUsed: [null, -1, 101, 38.5, NaN, Infinity, '38', [38]],
    quota: [null, [], {}, 'five_hour', [null], [five, five], [five, seven, spend, five], [{ ...five, kind: 'month' }], [five, { ...seven, used: 101 }],
      [{ ...five, used: -0.1 }], [{ ...five, used: NaN }], [{ ...five, used: '42' }], [{ kind: 'five_hour', used: 42 }], [{ ...five, reset: 1.5 }]],
  };
  const own = { activity: 'activity', loop: 'loop', lastProgressAt: 'progress', model: 'model', contextUsed: 'context', quota: 'quota' } as const;
  for (const [field, values] of Object.entries(wrong)) {
    for (const value of values) {
      const name = own[field as keyof typeof own];
      const lost = { ...whole, [name]: name === 'activity' ? 'unknown' : undefined };
      assert.deepEqual(read({ ...summary, [field]: value }), lost, `${field}: ${JSON.stringify(value)}`);
    }
  }
});

test('what is left is never more than it is, and nothing is left only when all is used', () => {
  const context = (contextUsed: number) => read({ contextUsed }).context;
  assert.deepEqual([0, 1, 99, 100].map(context), [100, 99, 1, 0]);
  const quota = (used: number) => read({ quota: [{ ...five, used }] }).quota![0].left;
  assert.deepEqual([0, 0.4, 42.5, 99.1, 99.9, 100].map(quota), [100, 99, 57, 1, 1, 0]);
  assert.deepEqual(read({ quota: [seven] }).quota!.map(({ kind }) => kind), ['seven_day'], 'one window alone is whole');
});

test('an older workstation gives its state, one that reads no conversation the word of the agent, and nothing goes over a measure', () => {
  const activity = (summary?: SessionSummary, declared?: string) => read(summary, declared).activity;
  assert.deepEqual((['busy', 'waiting', 'idle', 'shell', 'unknown'] as const).map((state) => activity({ state })),
    ['working', 'waiting_human', 'idle', 'unknown', 'unknown']);
  assert.equal(activity({ activity: 'waiting_background', state: 'busy' }, 'idle'), 'waiting_background');
  assert.equal(activity({ activity: 'compacting', state: 'busy' }), 'working', 'a word that this page does not know leaves the state');
  assert.equal(activity({ activity: 'unknown', state: 'busy' }, 'working'), 'unknown', 'the workstation says that it does not know');
  assert.equal(activity({ state: 'shell' }, 'working'), 'unknown');
  assert.deepEqual(['working', 'waiting', 'idle', 'done', ''].map((word) => activity(undefined, word)), ['working', 'waiting_human', 'idle', 'unknown', 'unknown']);
});

test('a model has its short name, and one of another form stays as it came', () => {
  for (const [id, name] of [
    ['claude-opus-5-6', 'Opus 5.6'], ['claude-opus-5-6[1m]', 'Opus 5.6'], ['claude-opus-5', 'Opus 5'], ['claude-haiku-4-5-20251001', 'Haiku 4.5'],
    ['claude-sonnet-5-20260101', 'Sonnet 5'], ['claude-3-5-sonnet-20241022', 'Sonnet 3.5'], ['claude-3-opus-latest', 'Opus 3'], ['claude-fable-5-2', 'Fable 5.2'],
    ['gpt-5', 'GPT-5'], ['gpt-5.3-codex', 'GPT-5.3 codex'], ['gpt-5.1-codex-mini-2026-01-31', 'GPT-5.1 codex mini'],
    ['openai/o9-pro', 'openai/o9-pro'], ['claude-next', 'claude-next'], ['gpt-oss-120b', 'gpt-oss-120b'],
  ]) assert.equal(modelName(id), name);
  const model = (id: unknown) => measured({ summary: { model: id } } as Pick<SessionRow, 'summary'>).model;
  assert.equal(model('x'.repeat(64)), 'x'.repeat(64));
  assert.equal(model('[1m]'), undefined, 'a mark alone is not a name');
});
