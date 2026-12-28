import * as profile from '../../../src/workstation/conversation/claude-profile.js';
import * as claudeSession from "../../../src/workstation/conversation/claude-session.js";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ClaudeChange, PickerProof, runClaudeChange, type GuardedClaudePort } from '../../../src/workstation/conversation/claude-change.js';
import { pickerRow } from '../../../src/workstation/conversation/claude-record.js';
import { isClaudeAction, isClaudeFrame, type ClaudeOrder } from '../../../src/trunk/claude-change.js';
import { captured, long80, sizedSubscription, subscription } from './fixtures/claude-picker.js';

const id = 'AAAAAAAAAAAAAAAAAAAAAA';
const order: ClaudeOrder = {
  v: 1, t: 'x-sx-claude', s: 3, ch: 2, sid: 'session', kind: 'order',
  orderId: '7:00000000-0000-4000-8000-000000000001', epoch: 7,
  grantExpiresAtMs: 30_000, capRevision: 1, action: { inspect: true },
};

describe('Claude change boundary', () => {
  it('accepts only closed actions and correctly directed orders', () => {
    expect(isClaudeFrame(order, 'site-to-station')).toBe(true);
    expect(isClaudeFrame(order, 'station-to-site')).toBe(false);
    expect(isClaudeFrame({ ...order, epoch: 8 }, 'site-to-station')).toBe(false);
    expect(isClaudeFrame({ ...order, ch: 1 }, 'site-to-station')).toBe(false);
    expect(isClaudeAction({ revision: id, model: id, level: 'high' })).toBe(false);
    expect(isClaudeAction({ revision: id, model: id, allowReread: 'true' })).toBe(false);
    expect(isClaudeAction({ revision: id, level: 'high' })).toBe(true);
  });

  it('recognizes native paired rows and rejects a different source or typed quotation', () => {
    const rows = readFileSync(new URL('./fixtures/claude-picker.jsonl', import.meta.url), 'utf8').trim().split('\n');
    const session = '00000000-0000-4000-8000-000000000000';
    const parse = (text: string, sid = session) =>
      pickerRow({ text, start: 4, bytes: Buffer.byteLength(text), oversized: false }, sid, '/fixture/project');
    expect(parse(rows[0])).toMatchObject({ command: 'model', type: 'system' });
    expect(parse(rows[1])).toMatchObject({ stdout: 'Kept model as `Sonnet 5.6`', type: 'system' });
    expect(parse(rows[5])).toMatchObject({ type: 'user', stdout: expect.stringContaining('Set effort level to high (this session only)') });
    expect(parse(rows[5], 'another-session')).toBeNull();
    expect(parse(rows[5].replace('"rowSource":"local"', '"rowSource":"typed"'))).toBeNull();
    expect(parse(rows[5].replace('"isSidechain":false', '"isSidechain":true'))).toBeNull();
  });
});

const sid = '00000000-0000-4000-8000-000000000000';
const cwd = '/fixture/project';
const rows = readFileSync(new URL('./fixtures/claude-picker.jsonl', import.meta.url), 'utf8').trim().split('\n');
const highStdout = 'Set effort level to high (this session only): Comprehensive implementation with extensive testing and documentation';
const xhighStdout = 'Set effort level to xhigh (this session only): Deeper reasoning than high, just below maximum (on supported models)';
const maxStdout = 'Set effort level to max (this session only): Maximum capability with deepest reasoning. ' +
  'May use excessive tokens resulting in long response times or overthinking. Use sparingly for the hardest tasks.';
type Walk = Parameters<typeof runClaudeChange>[0];
type Step = [string, Parameters<typeof captured>[0] | ReturnType<typeof subscription>, (number | string)[]?];

describe('guarded picker transitions', () => {
  const model: Step[] = [['/model', 'model-pasted'], ['\r', 'model-list']];
  const kept: Step = ['\x1b', 'model-kept', [0, 1]];
  const effort: Step[] = [['/effort', 'effort-pasted'], ['\r', 'effort-slider']];
  const revision: NonNullable<Walk['revision']> = {
    model: 'Sonnet 5.6', current: 3, level: 'medium', names: [null, 'Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Haiku 5.5'],
    levels: ['low', 'medium', 'high', 'xhigh', 'max'],
  };

  async function trial(steps: Step[], target?: Walk['target'], race?: { before: number; reason: 'stale-screen' | 'stale-epoch' | 'busy'; covered?: boolean },
    start = captured('after-reply')) {
    vi.useFakeTimers();
    try {
      const proof = new PickerProof({ path: '/unused', dev: 0, ino: 0 }, sid, cwd);
      let offset = 0;
      vi.spyOn(proof, 'boundary').mockImplementation(async () => offset);
      let frame = start;
      let seq = 41;
      const keys: string[] = [];
      const request = runClaudeChange({
        proof, now: () => performance.now(), target, revision: target ? revision : undefined,
        allowed: ['Opus 5.6', 'Sonnet 5.6', 'Haiku 5.5', 'Fable 5.2'],
        valid: async cleanup => !cleanup && race?.reason === 'busy' && keys.length >= race.before ? 'busy' : null,
        port: {
          snapshot: async () => ({ latestSeq: seq, frame: {...frame, seq} }),
          writeIfSeq: async (expected, key) => {
            if (race?.before === keys.length && race.reason !== 'busy') return race.reason;
            expect(expected).toBe(seq);
            const [data, screen, evidence] = steps[keys.length]!;
            expect(key).toBe(data);
            keys.push(key);
            frame = race?.covered && keys.length === race.before ? captured('permission') :
              typeof screen === 'string' ? captured(screen) : screen;
            seq++;
            for (const index of evidence ?? []) {
              const text = typeof index === 'number' ? rows[index]! : index;
              const bytes = Buffer.byteLength(text) + 1;
              proof.line({ text, start: offset, bytes, oversized: false });
              offset += bytes;
            }
            return 'written';
          },
        },
      });
      await vi.advanceTimersByTimeAsync(11_000);
      return { result: await request, keys };
    } finally { vi.useRealTimers(); }
  }

  it('inspects two panels and leaves both clean without setting a value', async () => {
    const steps: Step[] = [...model, kept, ...effort, ['\x1b', 'effort-cancelled', [2, 3]]];
    const { result, keys } = await trial(steps);
    expect(result).toMatchObject({ disposition: 'inspected', reading: revision });
    expect(keys).toEqual(steps.map(([key]) => key));
  });

  it.each([false, true])('moves Up before setting Fable (cached %s)', async cached => {
    const steps: Step[] = [...model, ['\x1b[A', 'model-list-up']];
    if (cached) steps.push(['s', 'confirm'], ['\r', 'model-set', [10, 11]]);
    else steps.push(['s', 'model-set', [10, 11]]);
    const { result, keys } = await trial(steps, { model: 'Fable 5.2', reread: true });
    expect(result).toMatchObject({ disposition: 'applied', reading: { model: 'Fable 5.2', level: null } });
    expect(keys).toEqual(steps.map(([key]) => key));
  });

  it('backs out of the cached model switch without reread approval', async () => {
    const steps: Step[] = [...model, ['\x1b[A', 'model-list-up'], ['s', 'confirm'], ['\x1b', 'confirm-back'], kept];
    const { result, keys } = await trial(steps, { model: 'Fable 5.2', reread: false });
    expect(result).toEqual({ disposition: 'refused', reason: 'reread-required' });
    expect(keys).toEqual(steps.map(([key]) => key));
  });

  it('sets high on the verified Sonnet slider', async () => {
    const steps: Step[] = [...model, kept, ...effort, ['\x1b[C', 'effort-right'], ['s', 'effort-set', [4, 5]]];
    const { result, keys } = await trial(steps, { level: 'high' });
    expect(result).toMatchObject({ disposition: 'applied', reading: { model: 'Sonnet 5.6', level: 'high' } });
    expect(keys).toEqual(steps.map(([key]) => key));
  });

  it('inspects the subscription model list and Opus slider without setting a value', async () => {
    const steps: Step[] = [
      ['/model', subscription('model-pasted')], ['\r', subscription('model-list')],
      ['\x1b', subscription('model-kept'), [0, rows[1]!.replace('Sonnet 5.6', 'Opus 5.6')]],
      ['/effort', subscription('effort-pasted')], ['\r', subscription('effort-slider')],
      ['\x1b', subscription('effort-cancelled'), [2, 3]],
    ];
    const { result, keys } = await trial(steps, undefined, undefined, subscription('empty'));
    expect(result).toMatchObject({ disposition: 'inspected', reading: {
      model: 'Opus 5.6', level: 'medium', names: [null, 'Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Haiku 5.5', null],
    } });
    expect(keys).toEqual(steps.map(([key]) => key));
  });

