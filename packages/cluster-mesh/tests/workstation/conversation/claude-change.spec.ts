import * as profile from '../../../src/workstation/conversation/claude-profile.js';
import * as claudeSession from "../../../src/workstation/conversation/claude-session.js";
import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ClaudeChange, PickerProof, runClaudeChange, type GuardedClaudePort } from '../../../src/workstation/conversation/claude-change.js';
import { parsePanel } from '../../../src/workstation/terminal/claude-picker.js';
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
    start = captured('after-reply'), animate?: (frame: typeof start, attempt: number) => typeof start | 'unknown', continuous?: 'xhigh' | 'max') {
    vi.useFakeTimers();
    try {
      const proof = new PickerProof({ path: '/unused', dev: 0, ino: 0 }, sid, cwd);
      let offset = 0;
      vi.spyOn(proof, 'boundary').mockImplementation(async () => offset);
      let frame = start;
      let seq = 41;
      const keys: string[] = [];
      let attempts = 0;
      const request = runClaudeChange({
        proof, now: () => performance.now(), target, revision: target ? revision : undefined,
        allowed: ['Opus 5.6', 'Sonnet 5.6', 'Haiku 5.5', 'Fable 5.2'],
        valid: async cleanup => !cleanup && race?.reason === 'busy' && keys.length >= race.before ? 'busy' : null,
        port: {
          snapshot: async () => {
            const panel = continuous && parsePanel(frame);
            if (panel && panel.kind === 'effort' && panel.levels[panel.focus] === continuous) {
              const alternate = frame.alternate!.map(row => {
                if (!row.includes('tab to toggle')) return row;
                if (continuous === 'xhigh') {
                  return row.replace(/(\x1b\[0;1;38;5;)\d+m(?:x(?:\x1b\[0;1;38;5;\d+m)?)?high/,
                    (_, prefix) => prefix + (seq % 2 ? '189' : '147') + 'mx' + prefix + '147mhigh');
                }
                return row.replace(/(\x1b\[0;1;38;5;)\d+(m)/g,
                  (_, prefix, suffix) => prefix + (seq % 2 ? '151' : '146') + suffix);
              });
              return { latestSeq: ++seq, frame: { ...frame, alternate, seq } };
            }
            return { latestSeq: seq, frame: { ...frame, seq } };
          },
          writeIfSeq: async (expected, key) => {
            if (race?.before === keys.length && race.reason !== 'busy') return race.reason;
            expect(expected).toBe(seq);
            if (key === 's' && animate) {
              const next = animate(frame, ++attempts);
              if (next === 'unknown') throw Error('write reply lost');
              if (next !== frame) {
                frame = next;
                seq++;
                return 'stale-screen';
              }
            }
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
      return { result: await request, keys, attempts };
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

  it.each(['xhigh', 'max'] as const)('settles %s with a new animation frame on every snapshot', async level => {
    const steps: Step[] = [...model, kept, ...effort, ['\x1b[C', 'effort-right'], ['\x1b[C', 'effort-xhigh']];
    if (level === 'max') steps.push(['\x1b[C', 'effort-max-different-keys']);
    steps.push(['s', 'effort-set', [4, rows[5]!.replace(highStdout, level === 'max' ? maxStdout : xhighStdout)]]);
    const { result, keys } = await trial(steps, { level }, undefined, undefined, undefined, level);
    expect(result).toMatchObject({ disposition: 'applied' });
    expect(keys.filter(key => key === 's')).toHaveLength(1);
  });

  it.each(['animation', 'persistent', 'semantic', 'foreign-output', 'unknown'] as const)('handles a Max save %s race', async race => {
    const steps: Step[] = [...model, kept, ...effort, ['\x1b[C', 'effort-right'],
      ['\x1b[C', 'effort-xhigh'], ['\x1b[C', 'effort-max-different-keys'],
      race === 'animation' ? ['s', 'effort-set', [4, rows[5]!.replace(highStdout, maxStdout)]]
        : ['\x1b', 'effort-cancelled']];
    const { result, keys, attempts } = await trial(steps, { level: 'max' }, undefined, undefined, (frame, attempt) => {
      if (race === 'unknown') return 'unknown';
      if (race === 'animation' && attempt > 1) return frame;
      const alternate = frame.alternate!.map((row, y) => {
        if (race === 'foreign-output') return y === 0 ? 'New output\x1b[K' : row;
        if (race === 'semantic') return row.replace('tab to toggle', 'Tab to toggle');
        return row.includes('xhigh') ? row.replace(/(\x1b\[0;1;38;5;)\d+(m)/g, (_, prefix, suffix) => prefix + (attempt % 2 ? '151' : '146') + suffix) : row;
      });
      return { ...frame, alternate };
    });
    if (race === 'animation') {
      expect(result).toMatchObject({ disposition: 'applied' });
      expect(keys.filter(key => key === 's')).toHaveLength(1);
      expect(attempts).toBe(2);
    } else {
      expect(result).toEqual(race === 'persistent' || race === 'foreign-output' ? { disposition: 'refused', reason: 'stale' }
        : { disposition: 'uncertain', reason: race === 'unknown' ? 'unproved' : 'unclean' });
      expect(keys).not.toContain('s');
      expect(attempts).toBe(race === 'persistent' ? 3 : 1);
    }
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
  'walks native dialog-open model and effort panels through the station at %s',
  async (size) => {
  const screen = (name: Parameters<typeof subscription>[0]) =>
    size === '150x45' ? subscription(name) : sizedSubscription(size, name);
    const home = temporaryFolder();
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

    const list = screen('model-list');
    const focus = '\x1b[0;38;5;153m❯ \x1b[0;38;5;248m';
    const marked = '\x1b[0;38;5;114m';
    const focused = '\x1b[0;38;5;153m';
    const opusRow = list.cursor.y;
    const familyLabels = size === '180x49';
    const label = (family: string, full: string) => familyLabels ? family : full;
    const opusLabel = label('Opus', 'Opus 5.6');
    const fableLabel = label('Fable', 'Fable 5.2');
    const sonnetLabel = label('Sonnet', 'Sonnet 5.6');
    const opus = '    ' + list.normal[opusRow]!.slice(list.normal[opusRow]!.indexOf('2.'));
    const focusRow = (y: number, number: string, name: string, style: string, mark = '') => {
      const row = list.normal[y]!;
      return '  ' + focus + row.slice(row.indexOf(number)).replace(name, style + name + mark + '\x1b[0m');
    };
    const focusedList = (y: number, row: string) => ({
      ...list, cursor: { x: 2, y }, normal: list.normal.map((line, i) => i === opusRow ? opus : i === y ? row : line),
    });
    const sonnetList = focusedList(opusRow + 2, focusRow(opusRow + 2, '4.', sonnetLabel, marked, ' ✔'));
    sonnetList.normal[opusRow] = opus.replace(marked + opusLabel + ' ✔', '\x1b[0m' + opusLabel);
    const modelPasted = screen('model-pasted');
    const sonnetPasted = { ...modelPasted, normal: modelPasted.normal.map(row => row.replace('currently Opus', 'currently Sonnet')) };
    const slider = screen('effort-slider');
    const withStop = (name: 'effort-xhigh' | 'effort-max-different-keys', titleRow: number) => {
      const ruler = slider.normal.find(row => row.includes('Ultracode'))!;
      const indent = /^ */.exec(ruler)![0].length;
      const block = captured(name).alternate!.slice(titleRow).map(row =>
        row.replace(/^ {44}(?=[F\x1b])/, ' '.repeat(indent))
          .replace(/^ {20}(?=May use)/, ' '.repeat(Math.max(0, (slider.cols - 110) >> 1))));
      const normal = [...slider.normal];
      const start = slider.normal.findIndex(row => row.includes('Effort'));
      normal.splice(start, block.length, ...block);
      return { ...slider, normal, cursor: { x: 0, y: start + block.length } };
    };
    const max = withStop('effort-max-different-keys', 36);
    const xhigh = withStop('effort-xhigh', 37);
    const composer = screen('effort-cancelled');
    const openEffort: Step[] = [['/effort', screen('effort-pasted')], ['\r', max]];
    const keepOpus: Step = ['\x1b', screen('model-kept'), [0, rows[1]!.replace('Sonnet 5.6', 'Opus 5.6')]];
    const readSonnet: Step[] = [['/model', sonnetPasted], ['\r', sonnetList],
      ['\x1b', screen('model-kept'), [0, 1]], ...openEffort];
    const steps: Step[] = [
      ['/model', modelPasted], ['\r', list], keepOpus, ...openEffort, ['\x1b', composer, [2, 3]],
      ['/model', modelPasted], ['\r', list], ['\x1b[B', focusedList(opusRow + 1, focusRow(opusRow + 1, '3.', fableLabel, focused))],
      ['\x1b[B', focusedList(opusRow + 2, focusRow(opusRow + 2, '4.', sonnetLabel, focused))],
      ['s', screen('model-kept'), [10, rows[11]!.replace('Fable 5.2', 'Sonnet 5.6')]],
      ...readSonnet, ['\x1b[D', xhigh], ['s', composer, [4, rows[5]!.replace(highStdout, xhighStdout)]],
      ...readSonnet.slice(0, -1), ['\r', xhigh], ['\x1b[C', max],
      ['s', composer, [4, rows[5]!.replace(highStdout, maxStdout)]],
    ];
    const finished = steps.length;
    steps.push(...readSonnet, ['\x1b[D', xhigh], ['\x1b', composer]);
    const interruptAt = steps.length - 1;
    const empty = screen('empty');
    let frame: ReturnType<typeof subscription> = { ...empty, normal: empty.normal.map((row, i) => i < empty.cursor.y - 1
      ? (i === empty.cursor.y - 2 ? 'The docs say “esc to interrupt” in a running session.' : `Earlier reply ${i}`) + '\x1b[K'
      : row) };
    let seq = 1;
    let now = 0;
    const keys: string[] = [];
    const send = vi.fn<ConstructorParameters<typeof ClaudeChange>[0]['send']>(async message => {
      expect(isClaudeFrame({ v: 1, t: order.t, s: 3, ch: 2, sid: order.sid, ...message }, 'station-to-site')).toBe(true);
      return true;
    });
    const snapshot = async () => ({ latestSeq: seq, frame: { ...frame, seq } });
    const cached = new Map<string, NonNullable<Awaited<ReturnType<ConstructorParameters<typeof ClaudeChange>[0]['port']['begin']>>>>();
    let refreshAfterProof = false;
    const station = new ClaudeChange({
      id, source, revision: 1, env: { XDG_CONFIG_HOME: home },
      root: { pid: 41, start: '1', sid, identity: 'fixture', uid: process.getuid!() },
      current: () => true, check: async () => null, lookup: async () => {
        if (keys.length >= interruptAt) return { ...source, status: 'busy' };
        if (parsePanel({ ...frame, seq })?.kind !== 'composer') {
          return { ...source, status: 'waiting', waitingFor: 'dialog open' };
        }
        return source;
      },
      invalidateSiblings: vi.fn(), send,
      port: {
        observe: async () => {
          if (refreshAfterProof && keys.length === finished && station.proof) {
            refreshAfterProof = false;
            seq++;
          }
          return { ...await snapshot(), lastHumanActivityAt: null, wallNow: now };
        },
        now: () => now, busy: () => false,
        begin: async (request, _binding, _current, run) => {
          const previous = cached.get(request.orderId);
          if (previous) return previous;
          const port: GuardedClaudePort = {
            snapshot,
            writeIfSeq: async (expected, key) => {
              expect(expected).toBe(seq);
              const [wanted, screen, evidence] = steps[keys.length]!;
              expect(key).toBe(wanted);
              keys.push(key);
              frame = typeof screen === 'string' ? captured(screen) : screen;
              seq++;
              if (evidence) {
                appendFileSync(path, evidence.map(item => typeof item === 'number' ? rows[item]! : item).join('\n') + '\n');
                const poll = await follower.poll();
                if (poll.state !== 'ok') throw new Error('Cannot read fixture transcript');
                for (const line of poll.lines) station.proof!.line(line);
              }
              return 'written';
            },
          };
          const receipt = await run(port, () => null);
          cached.set(request.orderId, receipt);
          return receipt;
        },
      },
    });
    await station.query();
    now = 500;
    await station.query();
    expect(send.mock.lastCall?.[0]).toMatchObject({ kind: 'state', value: { availability: 'inspect' } });
    const run = async (index: number, action: ClaudeOrder['action'], name: string, level: string | null) => {
      const orderId = '7:00000000-0000-4000-8000-00000000000' + index;
      await station.run({ ...order, kind: 'order', orderId, action }, true);
      const receipt = send.mock.lastCall?.[0];
      expect(receipt, JSON.stringify({ keys, receipt })).toMatchObject({
        kind: 'result', receipt: { orderId, disposition: index === 1 ? 'inspected' : 'applied' },
      });
      const state = send.mock.calls.at(-2)?.[0];
      expect(state).toMatchObject({ kind: 'state', value: { availability: 'ready',
        current: { model: { name }, level: level === null ? null : { token: level } } } });
      if (state?.kind !== 'state') throw new Error('Missing ready state');
      expect(send.mock.lastCall?.[0]).toMatchObject({ kind: 'result', receipt: {
        orderId, disposition: index === 1 ? 'inspected' : 'applied', revision: state.value.revision, current: state.value.current,
      } });
      return state.value;
    };
    const initial = await run(1, { inspect: true }, 'Opus 5.6', 'max');
    const sonnetChoice = initial.choices.find(choice => choice.name === 'Sonnet 5.6')!;
    expect(initial.choices.find(choice => choice.name === 'Opus 5.6')?.levels).toContainEqual({ token: 'max', label: 'Max' });
    const changed = await run(2, { revision: initial.revision!, model: sonnetChoice.id }, 'Sonnet 5.6', null);
    const lowered = await run(3, { revision: changed.revision!, level: 'xhigh' }, 'Sonnet 5.6', 'xhigh');
    refreshAfterProof = true;
    const restored = await run(4, { revision: lowered.revision!, level: 'max' }, 'Sonnet 5.6', 'max');
    await station.run({ ...order, orderId: '7:00000000-0000-4000-8000-000000000005',
      action: { revision: restored.revision!, level: 'xhigh' } }, true);
    expect(send.mock.lastCall?.[0]).toMatchObject({ kind: 'result', receipt: { disposition: 'refused', reason: 'busy' } });
    const replayId = '7:00000000-0000-4000-8000-000000000001';
    send.mockClear();
    await station.run({ ...order, orderId: replayId }, true);
    expect(send.mock.calls).toEqual([[{ kind: 'result', receipt: cached.get(replayId) }]]);
    expect(restored.choices.find(choice => choice.name === 'Sonnet 5.6')?.levels)
      .toContainEqual({ token: 'max', label: 'Max' });
    expect(keys.slice(finished)).not.toContain('s');
    expect(keys).toEqual(steps.map(([key]) => key));
    expect(readFileSync(defaults, 'utf8')).toBe(saved);
  });

it('waits for a newline before proving a native effort change', async () => {
  const path = join(temporaryFolder(), 'main.jsonl');
  writeFileSync(path, '');
  const file = (await identifyFile(path))!;
  const proof = new PickerProof(file, sid, cwd);
  const follower = new Follower(file, 0);
  const read = async () => {
    const poll = await follower.poll();
    if (poll.state === 'ok') for (const row of poll.lines) proof.line(row);
    return poll.state;
  };
  const expected = { type: 'user', stdout: 'Set effort level to high (this session only): Comprehensive implementation with extensive testing and documentation' } as const;
  proof.arm('effort', await proof.boundary());
  appendFileSync(path, rows[4] + '\n');
  await read();
  proof.mark(await proof.boundary());
  appendFileSync(path, rows[5]!);
  for (let i = 0; i < 2; i++) {
    expect(await read()).toBe('ok');
    expect(proof.matches(expected)).toBeUndefined();
  }
  appendFileSync(path, '\n');
  expect(await read()).toBe('ok');
  expect(proof.matches(expected)).toBe(true);
});

it.each(['old offset', 'wrong effort', 'missing description', 'wrong parent', 'sibling', 'system Set', 'quoted text'] as const)(
  'does not let %s prove a change', variant => {
    const proof = new PickerProof({ path: '/unused', dev: 0, ino: 0 }, sid, cwd);
    const row = (text: string, start: number) => proof.line({ text, start, bytes: text.length, oversized: false });
    proof.arm('effort', 500);
    row(rows[4]!, 500);
    proof.mark(1200);
    const record = JSON.parse(rows[5]!);
    if (variant === 'wrong effort') record.message.content = record.message.content.replace('high', 'low');
    if (variant === 'missing description') record.message.content = record.message.content.replace(highStdout,
      'Set effort level to high (this session only):');
    if (variant === 'wrong parent') record.parentUuid = 'unrelated';
    if (variant === 'sibling') record.isSidechain = true;
    if (variant === 'system Set') {
      record.type = 'system';
      record.subtype = 'local_command';
      record.isMeta = false;
      record.content = record.message.content;
      record.commandRun = { command: 'effort', args: '' };
      delete record.message;
    }
    if (variant === 'quoted text') record.message.content = 'The CLI said ' + record.message.content;
    row(JSON.stringify(record), variant === 'old offset' ? 1100 : 1200);
    expect(proof.matches({ type: 'user', stdout: highStdout })).toBe(false);
  },
);

it('fails closed when the gateway is set only in Claude settings', async () => {
  const home = temporaryFolder();
  const config = join(home, 'settings.json');
  const session = {
    pid: 42, cwd: home, procStart: '1', sessionId: sid, status: 'idle', transcript: null,
  };
  const key = 'sk-ant-synthetic-12345678901234567890';
  writeFileSync(join(home, '.claude.json'), JSON.stringify({
    customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
  }));
  writeFileSync(config, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example' } }));
  expect(await profile.resolveDirect(session, new Map([
    ['HOME', home], ['CLAUDE_CONFIG_DIR', home], ['ANTHROPIC_API_KEY', key],
  ]), ['claude'], join(home, 'managed'))).toBeNull();
});

it('waits for the complete pasted command and two matching reads before Return', async () => {
  vi.useFakeTimers();
  try {
    const proof = new PickerProof({ path: '/unused', dev: 0, ino: 0 }, sid, cwd);
    vi.spyOn(proof, 'boundary').mockResolvedValue(0);
    let frame = { ...captured('after-reply'), seq: 41 };
    const keys: string[] = [];
    const run = runClaudeChange({
      now: () => performance.now(), proof, allowed: ['Sonnet 5.6'], valid: async () => null,
      port: {
        snapshot: async () => ({ latestSeq: frame.seq, frame }),
        writeIfSeq: async (_seq, key) => {
          keys.push(key);
          if (key === '/model') frame = { ...captured('partial-paste'), seq: 42 };
          if (key === '\r') frame = { ...captured('permission'), seq: 46 };
          return 'written';
        },
      },
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(keys).toEqual(['/model']);
    const complete = captured('model-pasted');
    frame = { ...complete, seq: 43,
      alternate: complete.alternate!.map((row, i) => i === 36 ? row.replace('❯', ' ') : row) };
    await vi.advanceTimersByTimeAsync(200);
    expect(keys).toEqual(['/model']);
    frame = { ...complete, seq: 44, tail: '\x1b[' };
    await vi.advanceTimersByTimeAsync(200);
    expect(keys).toEqual(['/model']);
    frame = { ...complete, seq: 45 };
    await vi.advanceTimersByTimeAsync(150);
    expect(keys).toEqual(['/model', '\r']);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await run).toEqual({ disposition: 'uncertain', reason: 'unclean' });
    expect(keys).toEqual(['/model', '\r']);
  } finally { vi.useRealTimers(); }
});

it('binds the native file-history marker and harness caveat to the command before accepting stdout', () => {
  const native = rows.slice(-4);
  function test(match: boolean) {
    const proof = new PickerProof({ path: '/unused', dev: 0, ino: 0 }, sid, cwd);
    proof.arm('effort', 500);
    proof.mark(1200);
    let start = 500;
    for (const [index, original] of native.entries()) {
      const text = !match && index === 1 ? original.replace('000000000101', '000000000999') : original;
      const bytes = Buffer.byteLength(text) + 1;
      proof.line({text, bytes, start, oversized: false});
      start += bytes;
    }
    return proof.matches({ type: 'user', stdout: 'Set effort level to high (this session only): Comprehensive implementation with extensive testing and documentation' });
  }
  expect(test(true)).toBe(true);
  expect(test(false)).toBe(false);
});

it('accepts only one native last-prompt row linked to the proven result', () => {
  const result = JSON.parse(rows[5]!);
  const bookkeeping = { type: 'last-prompt', lastPrompt: 'Previous prompt', leafUuid: result.uuid, sessionId: sid };
  for (const [extra, expected] of [
    [[bookkeeping], true],
    [[{ ...bookkeeping, leafUuid: 'other-leaf' }], false],
    [[{ ...bookkeeping, sessionId: 'other-session' }], false],
    [[{ ...bookkeeping, message: { role: 'user' } }], false],
    [[bookkeeping, bookkeeping], false],
    [[bookkeeping, JSON.parse(rows[4]!)], false],
    [[bookkeeping, { type: 'user', sessionId: sid, cwd, message: { role: 'user', content: 'new input' } }], false],
  ] as const) {
    const proof = new PickerProof({ path: '/unused', dev: 0, ino: 0 }, sid, cwd);
    proof.arm('effort', 0);
    proof.mark(1);
    for (const [start, text] of [rows[4]!, rows[5]!, ...extra.map(row => JSON.stringify(row))].entries()) {
      proof.line({ text, start, bytes: Buffer.byteLength(text), oversized: false });
    }
    expect(proof.matches({ type: 'user', stdout: highStdout })).toBe(expected);
  }
});

it('keeps picker proof across the measured route and cost bookkeeping on a resumed session', () => {
  const route = { type: 'api-request-route', provider: 'customEndpoint', credential: 'key', sessionId: sid };
  const cost = { type: 'cost-state', sessionId: sid, totalCostUSD: 0.00064, totalAPIDuration: 1926,
    totalAPIDurationWithoutRetries: 1838, totalToolDuration: 0, totalLinesAdded: 0, totalLinesRemoved: 0,
    totalDuration: 15702, startTime: 1798445998161, modelUsage: { 'claude-sonnet-5-6': {
      inputTokens: 160, outputTokens: 16, thinkingTokens: 0, cacheReadInputTokens: 1600, cacheCreationInputTokens: 0,
      cacheCreationEphemeral5mInputTokens: 0, cacheCreationEphemeral1hInputTokens: 0, webSearchRequests: 0, costUSD: 0.00064,
    } }, hasUnknownModelCost: false };
  const metadata = [
    { type: 'mode', mode: 'normal', sessionId: sid },
    { type: 'permission-mode', permissionMode: 'default', sessionId: sid },
    { type: 'atis-latch', atis: '', sessionId: sid },
  ];
  for (const [before, after, expected] of [
    [route, cost, true],
    [{ ...route, sessionId: 'other-session' }, cost, false],
    [route, { ...cost, content: 'other input' }, false],
    [{ ...route, provider: 'anthropic', credential: 'login' }, { type: 'permission-mode', permissionMode: 'auto', sessionId: sid }, true],
    [{ ...route, provider: 'anthropic', credential: 'none' }, { type: 'permission-mode', permissionMode: 'bypassPermissions', sessionId: sid }, true],
    [{ ...route, provider: 'unrecorded', credential: 'unrecorded' }, cost, true],
    [{ ...route, provider: 'other' }, cost, false],
    [route, { type: 'permission-mode', permissionMode: 'unknown-mode', sessionId: sid }, false],
    [{ type: 'api-request', sessionId: sid }, cost, false],
  ] as const) {
    const proof = new PickerProof({ path: '/unused', dev: 0, ino: 0 }, sid, cwd);
    proof.arm('effort', 0);
    proof.mark(2);
    for (const [start, text] of [JSON.stringify(before), rows[4]!, rows[5]!, ...metadata.map(row => JSON.stringify(row)), JSON.stringify(route), JSON.stringify(after)].entries()) {
      proof.line({ text, start, bytes: Buffer.byteLength(text), oversized: false });
    }
    expect(proof.matches({ type: 'user', stdout: highStdout })).toBe(expected);
  }
});

it('admits direct subscription sign-in with user and project defaults and optional policy', async ({ onTestFinished }) => {
  const home = temporaryFolder();
  const project = join(home, 'project');
  const session = { pid: 42, cwd: project, procStart: '1', sessionId: sid, status: 'idle', transcript: null };
  const env = new Map([['HOME', home]]);
  const auth = join(home, '.claude.json');
  const user = join(home, '.claude', 'settings.json');
  mkdirSync(join(home, '.claude'));
  mkdirSync(join(project, '.claude'), { recursive: true });
  writeFileSync(auth, JSON.stringify({ oauthAccount: { accountUuid: 'synthetic-a' }, cache: 'x'.repeat(563 * 1024) }));
  writeFileSync(user, JSON.stringify({ model: 'opus', effortLevel: 'medium' }));
  writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ model: 'sonnet', effortLevel: 'high' }));
  const check = () => profile.resolveDirect(session, env, ['claude', '--resume', '--remote-control'], join(home, 'managed'));
  const first = await check();
  expect(first?.allowed).toEqual(['Opus 5.6', 'Fable 5.2', 'Sonnet 5.6', 'Haiku 5.5']);
  writeFileSync(auth, JSON.stringify({ oauthAccount: { accountUuid: 'synthetic-b' } }));
  expect((await check())?.stamp).not.toBe(first?.stamp);
  writeFileSync(user, JSON.stringify({ availableModels: ['claude-opus-5-6', 'claude-unlisted-variant'] }));
  expect((await check())?.allowed).toEqual(['Opus 5.6']);
  for (const key of ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY', 'HTTPS_PROXY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    env.set(key, 'redirect');
    expect(await check()).toBeNull();
    env.delete(key);
  }
  writeFileSync(user, JSON.stringify({ apiKeyHelper: 'synthetic-helper' }));
  expect(await check()).toBeNull();
});

it('uses the revised Claude refusal vocabulary on the wire', () => {
  const state = (reason: string) => ({ v: 1, t: order.t, s: 3, ch: 2, sid: order.sid, kind: 'state',
    value: { availability: 'unavailable', reason, revision: null, expiresAtMs: null, current: { model: null, level: null }, choices: [] } });
  for (const reason of ['tool', 'version', 'route', 'layout', 'no-guard', 'denied']) {
    expect(isClaudeFrame(state(reason), 'station-to-site')).toBe(true);
  }
  expect(isClaudeFrame(state('unsupported'), 'station-to-site')).toBe(false);
});

it('distinguishes drafts, queued messages, foreground activity and unreadable layouts', async () => {
  const empty = subscription('empty');
  const typed = { ...empty, normal: empty.normal.map(row => row.replace('\x1b[0;2m', '')) };
  const send = vi.fn(async () => true);
  let frame = typed;
  const station = new ClaudeChange({
    id, revision: 1, source: { pid: 42, cwd, procStart: '1', sessionId: sid, status: 'idle', transcript: null },
    root: null, env: {}, current: () => true, check: async () => null, lookup: async () => null,
    invalidateSiblings: vi.fn(), send,
    port: {
      now: () => 1, busy: () => false, begin: vi.fn(),
      observe: async () => ({ frame, latestSeq: frame.seq, lastHumanActivityAt: null, wallNow: 1 }),
    },
  });
  await station.query();
  const withStatus = (status: string) => ({ ...empty, normal: empty.normal.map((row, index) =>
    index === empty.cursor.y - 2 ? status + '\x1b[K' : row) });
  frame = withStatus('  Press ↑ to edit queued messages');
  await station.query();
  frame = withStatus('✻ Working (esc to interrupt)');
  await station.query();
  frame = { ...empty, normal: empty.normal.map((row, index) => index === empty.cursor.y ? '\x1b[K' : row) };
  await station.query();
  expect(send.mock.calls).toMatchObject([
    [{ kind: 'state', value: { availability: 'busy', reason: 'draft' } }],
    [{ kind: 'state', value: { availability: 'busy', reason: 'queued' } }],
    [{ kind: 'state', value: { availability: 'busy', reason: 'busy' } }],
    [{ kind: 'state', value: { availability: 'unavailable', reason: 'layout' } }],
  ]);
});

it('admits a waiting launcher and three non-reading workers but blocks a reading child or sibling', async () => {
  const home = temporaryFolder();
  const proc = join(home, 'proc');
  mkdirSync(join(home, 'sessions'));
  const source = { pid: 42, cwd: home, sessionId: sid, procStart: '100', status: 'idle',
    transcript: { path: join(home, 'projects', 'work', 'transcript.jsonl'), dev: 1, ino: 1, birthtimeNs: '1' } };
  const lookup = vi.spyOn(claudeSession, 'findClaudeSession').mockResolvedValue(source);
  onTestFinished(() => lookup.mockRestore());
  for (let i = 0; i < 300; i++) writeFileSync(join(home, 'sessions', (1000 + i) + '.json'), '{}');
  const add = (pid: number, name: string, parent: number, exe = true) => {
    const path = join(proc, String(pid));
    mkdirSync(join(path, 'fd'), { recursive: true });
    mkdirSync(join(path, 'fdinfo'));
    const stat = Array<string>(20).fill('0');
    stat[0] = 'S';
    stat[1] = String(parent);
    stat[2] = '42';
    stat[4] = '1';
    stat[5] = '42';
    stat[19] = '100';
    writeFileSync(join(path, 'stat'), pid + ' (' + name + ') ' + stat.join(' '));
    writeFileSync(join(path, 'wchan'), 'do_wait');
    if (exe) writeFileSync(join(path, 'exe'), 'fixture ' + pid);
    return path;
  };
  const fd = (path: string, n: number, flags: string) => {
    symlinkSync('/dev/tty', join(path, 'fd', String(n)));
    writeFileSync(join(path, 'fdinfo', String(n)), 'flags:\t' + flags + '\n');
  };
  const parent = add(41, 'bash', 1);
  fd(parent, 0, '0100000');
  fd(parent, 1, '02');
  fd(parent, 2, '02');
  add(42, 'claude', 41);
  const node = add(43, 'node', 42);
  add(44, 'node', 42);
  add(45, 'bash', 42);
  add(46, 'vanishing', 1, false);
  const check = () => profile.qualify(41, '100', source, { env: {}, proc });
  // Reaching the executable fingerprint proves the fixture passed the layout checks.
  expect.soft(await check()).toBe('version');
  writeFileSync(join(parent, 'fdinfo', '0'), 'flags:\t02\n');
  expect.soft(await check()).toBe('version');
  fd(parent, 3, '02');
  expect(await check()).toBe('layout');
  rmSync(join(parent, 'fd', '3'));
  fd(node, 1, '0100001');
  expect.soft(await check()).toBe('version');
  fd(node, 2, '0100002');
  expect(await check()).toBe('layout');
  rmSync(join(node, 'fd', '2'));
  const sibling = add(47, 'bash', 41);
  fd(sibling, 0, '0100000');
  expect(await check()).toBe('layout');
  rmSync(join(sibling, 'fd', '0'));
  writeFileSync(join(parent, 'wchan'), 'pipe_read');
  expect(await check()).toBe('layout');
});

it('releases the station after an abandoned run and ignores its late continuation', async () => {
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const writeIfSeq = vi.fn();
  let first = true;
  let work: Promise<unknown> | undefined;
  const frame = subscription('empty');
  const send = vi.fn<ConstructorParameters<typeof ClaudeChange>[0]['send']>(async () => true);
  const station = new ClaudeChange({
    id, revision: 1, source: { pid: 42, cwd, procStart: '1', sessionId: sid, status: 'idle', transcript: null },
    root: null, env: {}, current: () => true, check: async () => null, lookup: async () => null,
    invalidateSiblings: vi.fn(), send,
    port: {
      now: () => 1, busy: () => false,
      observe: async () => {
        if (first) { first = false; await late.promise; }
        return { frame, latestSeq: frame.seq, lastHumanActivityAt: null, wallNow: 1 };
      },
      begin: async (request, _binding, _current, run) => {
        work = run({ snapshot: async () => ({ frame, latestSeq: frame.seq }), writeIfSeq }, () => 'control-lost');
        started.resolve();
        await resume.promise;
        return { orderId: request.orderId, disposition: 'uncertain', reason: 'timeout' };
      },
    },
  });
  const pending = station.run(order, true);
  await started.promise;
  expect(station.active).toBe(true);
  resume.resolve();
  await pending;
  expect.soft(station.active).toBe(false);
  await station.query(true);
  expect(send.mock.lastCall?.[0]).toMatchObject({ kind: 'state' });
  late.resolve();
  await work;
  expect(writeIfSeq).not.toHaveBeenCalled();
});


it('returns the completed order receipt after its reading is gone', async () => {
  const receipt = {
    orderId: order.orderId, disposition: 'inspected', revision: id,
    current: { model: { id, name: 'Sonnet 5.6', provider: { key: 'anthropic', name: 'Anthropic' } }, level: null },
  } as const;
  const send = vi.fn<ConstructorParameters<typeof ClaudeChange>[0]['send']>(async () => true);
  const station = new ClaudeChange({
    id, revision: 1, source: { pid: 42, cwd, procStart: '1', sessionId: sid, status: 'idle', transcript: null },
    root: null, env: {}, current: () => true, check: async () => null, lookup: async () => null,
    invalidateSiblings: vi.fn(), send,
    port: { now: () => 1, busy: () => false, observe: vi.fn(), begin: async () => receipt },
  });
  await station.run(order, true);
  expect(send.mock.calls).toEqual([[{ kind: 'result', receipt }]]);
});
