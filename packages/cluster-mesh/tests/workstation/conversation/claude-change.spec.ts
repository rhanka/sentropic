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

  it('selects Max with s and a native user receipt', async () => {
    const receipt = rows[5]!.replace(highStdout, maxStdout);
    const steps: Step[] = [...model, kept, ...effort, ['\x1b[C', 'effort-right'],
      ['\x1b[C', 'effort-xhigh'], ['\x1b[C', 'effort-max-different-keys'], ['s', 'effort-set', [4, receipt]]];
    const { result, keys } = await trial(steps, { level: 'max' });
    expect(result).toMatchObject({ disposition: 'applied', reading: { model: 'Sonnet 5.6', level: 'max' } });
    expect(keys).toEqual(steps.map(([key]) => key));
  });

  it.each(['on', 'unknown', ''])('refuses an Ultracode reading of %j as layout', async status => {
    const slider = subscription('effort-slider');
    const unsafe = { ...slider, normal: slider.normal.map(row => row.replace('moff\x1b', 'm' + status + '\x1b')) };
    const steps: Step[] = [...model, kept, ['/effort', subscription('effort-pasted')],
      ['\r', unsafe], ['\x1b', subscription('effort-cancelled'), [2, 3]]];
    const { result, keys } = await trial(steps, { level: 'high' });
    expect(result).toEqual({ disposition: 'refused', reason: 'layout' });
    expect(keys).toEqual(steps.map(([key]) => key));
  });

  it('refuses layout if Ultracode changes on an arrow redraw', async () => {
    const high = captured('effort-right');
    const unsafe = { ...high, alternate: high.alternate!.map(row => row.replace('moff\x1b', 'mon\x1b')) };
    const steps: Step[] = [...model, kept, ...effort, ['\x1b[C', unsafe], ['\x1b', 'effort-cancelled', [2, 3]]];
    const { result, keys } = await trial(steps, { level: 'high' });
    expect(result).toEqual({ disposition: 'refused', reason: 'layout' });
    expect(keys).toEqual(steps.map(([key]) => key));
  });

  it.each([0, 1, 2, 3, 4, 5, 6])('unwinds only owned input when a background turn starts before effort key %s', async before => {
    const forward: Step[] = [...model, kept, ...effort, ['\x1b[C', 'effort-right'], ['s', 'effort-set', [4, 5]]];
    const steps = forward.slice(0, before);
    if (before === 1 || before === 4) {
      const name = before === 1 ? '/model' : '/effort';
      const frame = captured(before === 1 ? 'model-pasted' : 'effort-pasted');
      for (let length = name.length - 1; length >= 0; length--) {
        const text = name.slice(0, length);
        const alternate = frame.alternate!.map((row, i) => i === frame.cursor.y
          ? '❯ ' + text + '\x1b[K' : i < frame.cursor.y - 1 ? '\x1b[K' : row);
        steps.push(['\x7f', { ...frame, alternate, cursor: { x: 2 + length, y: frame.cursor.y } }]);
      }
    }
    if ([2, 5, 6].includes(before)) steps.push(['\x1b', before === 2 ? 'model-kept' : 'effort-cancelled']);
    const { result, keys } = await trial(steps, { level: 'high' }, { before, reason: 'busy' });
    expect(result).toEqual({ disposition: 'refused', reason: 'busy' });
    expect(keys).toEqual(steps.map(([key]) => key));
    expect(keys).not.toContain('s');
  });

  it('deletes the normal-buffer paste one key at a time after the turn starts', async () => {
    const oneDel = long80('one-del-low');
    const steps: Step[] = [['/model', sizedSubscription('80x30', 'model-pasted')], ['\x7f', oneDel]];
    for (let length = '/mode'.length - 1; length >= 0; length--) {
      const text = '/mode'.slice(0, length);
      const normal = [...oneDel.normal];
      normal[oneDel.cursor.y] = '❯ ' + text + '\x1b[K';
      if (!text) normal.fill('\x1b[K', oneDel.cursor.y + 2);
      steps.push(['\x7f', { ...oneDel, normal, cursor: { x: 2 + length, y: oneDel.cursor.y } }]);
    }
    const { result, keys } = await trial(steps, undefined, { before: 1, reason: 'busy' }, sizedSubscription('80x30', 'empty'));
    expect(result).toEqual({ disposition: 'refused', reason: 'busy' });
    expect(keys).toEqual(['/model', ...Array(6).fill('\x7f')]);
  });

  it.each([2, 3, 4])('unwinds the model walk when a background turn starts before key %s', async before => {
    const forward: Step[] = [...model, ['\x1b[A', 'model-list-up'], ['s', 'confirm']];
    const steps = forward.slice(0, before);
    if (before === 4) steps.push(['\x1b', 'confirm-back']);
    steps.push(['\x1b', 'model-kept']);
    const { result, keys } = await trial(steps, { model: 'Fable 5.2', reread: true }, { before, reason: 'busy' });
    expect(result).toEqual({ disposition: 'refused', reason: 'busy' });
    expect(keys).toEqual(steps.map(([key]) => key));
  });

  it('does not cancel a foreign card drawn over the picker when a turn starts', async () => {
    const { result, keys } = await trial([...model], { level: 'high' }, { before: 2, reason: 'busy', covered: true });
    expect(result).toEqual({ disposition: 'uncertain', reason: 'unclean' });
    expect(keys).toEqual(['/model', '\r']);
  });

  it.each(['narrow', 'wrapped', 'cut'] as const)('refuses a %s viewport before sending any key', async variant => {
    const frame = sizedSubscription('80x30', 'empty');
    const start = variant === 'narrow' ? { ...frame, cols: 79 } : variant === 'wrapped'
      ? { ...frame, normalWrapped: frame.normal.map((_, i) => i === frame.cursor.y) }
      : { ...frame, normal: frame.normal.map((row, i) => i === frame.cursor.y - 1 ? '\x1b[K' : row) };
    const { result, keys } = await trial([], undefined, undefined, start);
    expect(result).toEqual({ disposition: 'refused', reason: 'layout' });
    expect(keys).toEqual([]);
  });

  it.each([0, 1, 2, 3, 4, 5, 6])('sends no later key when the host loses the epoch at write %s', async before => {
    const steps: Step[] = [...model, kept, ...effort, ['\x1b[C', 'effort-right'], ['s', 'effort-set', [4, 5]]];
    const { result, keys } = await trial(steps, { level: 'high' }, { before, reason: 'stale-epoch' });
    expect(result).toEqual({ disposition: 'uncertain', reason: 'control-lost' });
    expect(keys).toEqual(steps.slice(0, before).map(([key]) => key));
  });
});

import { join } from 'node:path';
import { temporaryFolder } from './fixtures.js';
import { Follower } from '../../../src/workstation/conversation/follower.js';
import { identifyFile } from '../../../src/workstation/conversation/transcript-file.js';

it.each(['150x45', '180x49', '197x63'] as const)(
  'publishes subscription Max and applies a model change, a lower effort, and Max again at %s',
  async (size) => {
  const screen = (name: Parameters<typeof subscription>[0]) =>
    size === '150x45' ? subscription(name) : sizedSubscription(size, name);
    const home = mkdtempSync('/tmp/claude-subscription-');
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'synthetic' } }));
    const pane = join(home, 'sentropic', 'pane');
    mkdirSync(pane, { recursive: true, mode: 0o700 });
    writeFileSync(join(pane, sid + '.json'), JSON.stringify({ id: sid, pid: 42, tasks: 2, crons: 1 }), { mode: 0o600 });
    const defaults = join(home, '.claude', 'settings.json');
    mkdirSync(join(home, '.claude'));
    const saved = JSON.stringify({ model: 'opus', effortLevel: 'medium' });
    writeFileSync(defaults, saved);
    const path = join(home, 'transcript.jsonl');
    writeFileSync(path, JSON.stringify({ type: 'system', subtype: 'turn_duration', sessionId: sid, cwd,
      isSidechain: false, pendingBackgroundAgentCount: 1, pendingWorkflowCount: 1 }) + '\n');
    const transcript = (await identifyFile(path))!;
    const follower = new Follower(transcript, 0);
    const source = { pid: 42, cwd, procStart: '1', sessionId: sid, status: 'idle' as const, transcript };
    // The fixture replaces live executable qualification, then runs the real route resolver.
    const qualify = vi.spyOn(profile, 'qualify').mockImplementation(async () =>
      await profile.resolveDirect(source, new Map([['HOME', home]]),
        ['claude', '--resume', '--remote-control'], join(home, 'managed')) ?? 'route');
    onTestFinished(() => { qualify.mockRestore(); });

