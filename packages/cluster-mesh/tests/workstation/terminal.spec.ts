import { describe, expect, it } from 'vitest';
import {
  CliQuestionWatcher,
  boundedTerminalPaint,
  createTerminalReplyFilter,
  detectCliQuestion,
  detectLocalControlReclaim,
  frameFromRetained,
  isAllowlistedTerminalReply,
  loadHeadlessTerminal,
  registerHeadlessTerminalCtor,
  type HeadlessCtor,
} from '../../src/workstation/terminal/index.js';

function createFakeHeadless(lines: string[]): HeadlessCtor {
  return class FakeHeadless {
    readonly cols: number;
    readonly rows: number;
    readonly buffer: {
      readonly active: {
        readonly type: 'normal' | 'alternate';
        readonly viewportY: number;
        readonly baseY: number;
        readonly cursorX: number;
        readonly cursorY: number;
        readonly length: number;
        getLine(y: number): {
          readonly isWrapped: boolean;
          translateToString(trim?: boolean): string;
          getCell(x: number): undefined;
        } | undefined;
      };
    };
    constructor(opts: { cols: number; rows: number }) {
      this.cols = opts.cols;
      this.rows = opts.rows;
      this.buffer = {
        active: {
          type: 'normal',
          viewportY: 0,
          baseY: 0,
          cursorX: 0,
          cursorY: 0,
          length: lines.length,
          getLine: (y: number) =>
            lines[y] === undefined
              ? undefined
              : { isWrapped: false, translateToString: () => lines[y]!, getCell: () => undefined },
        },
      };
    }
    write(_data: string, cb?: () => void) { cb?.(); }
    resize() {}
    dispose() {}
  };
}

describe('workstation/terminal screen-shadow, cli-question, reply-filter, reclaim', () => {
  it('enforces injected HeadlessCtor and boundedTerminalPaint', async () => {
    const fake = createFakeHeadless(['hello world']);
    const frame = await frameFromRetained('hello world', 1, 80, 24, undefined, fake);
    expect(frame?.rows[0]).toBeDefined();
    expect(boundedTerminalPaint({ frame: frame!, latestSeq: 1 })?.seq).toBe(1);
    registerHeadlessTerminalCtor(fake);
    expect(await loadHeadlessTerminal()).toBe(fake);
  });

  it('detects CLI permission prompts and runs CliQuestionWatcher with injected ctor', async () => {
    const screen = ['Do you want to proceed?', '❯ 1. Yes', '  2. No, reject', 'Esc to cancel'].join('\n');
    expect(detectCliQuestion(screen, 'claude')?.kind).toBe('permission');
    const watcher = new CliQuestionWatcher({ headlessCtor: createFakeHeadless(screen.split('\n')) });
    const res = await watcher.poll(
      [{ id: 's1', incarnation: 'i1', latestSeq: 1, status: 'running', profile: 'claude' }],
      async () => ({ chunks: [{ seq: 1, data: screen }], latestSeq: 1, incarnation: 'i1' }),
    );
    expect(res.get('s1')?.kind).toBe('permission');
    watcher.dispose();
  });

  it('filters terminal replies with token bucket and detects local control reclaim', () => {
    expect(isAllowlistedTerminalReply('\x1b[?62;4c')).toBe(true);
    expect(isAllowlistedTerminalReply('\x1b[1;1R')).toBe(true);
    expect(isAllowlistedTerminalReply('rm -rf /')).toBe(false);
    const filter = createTerminalReplyFilter({ now: () => 0 });
    expect(filter.check('\x1b[?62;4c', 0)).toEqual({ allowed: true });
    for (let i = 0; i < 19; i += 1) filter.check('\x1b[?62;4c', 0);
    expect(filter.check('\x1b[?62;4c', 0)).toEqual({ allowed: false, reason: 'reply-rate-limited' });
    expect(detectLocalControlReclaim(new TextEncoder().encode('\x1b[?62;4c'), true)).toEqual({ reclaim: false });
    expect(detectLocalControlReclaim(new TextEncoder().encode('x'), true)).toEqual({
      reclaim: true,
      reason: 'physical-human-keypress',
      byteLength: 1,
    });
    expect(detectLocalControlReclaim(new TextEncoder().encode('x'), false)).toEqual({ reclaim: false });
  });
});
