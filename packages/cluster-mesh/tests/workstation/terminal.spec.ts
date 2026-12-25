import { describe, expect, it } from 'vitest';
import {
  CliQuestionWatcher,
  NATIVE_TERMINAL_RESET_MARKER as marker,
  composeScreenPaint,
  boundedTerminalPaint,
  createTerminalReplyFilter,
  detectCliQuestion,
  detectLocalControlReclaim,
  frameFromRetained,
  isAllowlistedTerminalReply,
  loadHeadlessTerminal,
  registerHeadlessTerminalCtor,
  ScreenShadow,
  type HeadlessCtor,
} from '../../src/workstation/terminal/index.js';

function makeCell(ch = ' ') {
  return {
    getWidth: () => 1, getChars: () => ch, getFgColor: () => 0, getBgColor: () => 0,
    isBold: () => 0, isItalic: () => 0, isDim: () => 0, isUnderline: () => 0,
    isBlink: () => 0, isInverse: () => 0, isInvisible: () => 0, isStrikethrough: () => 0,
    isOverline: () => 0, isFgRGB: () => false, isBgRGB: () => false,
    isFgPalette: () => false, isBgPalette: () => false, isBgDefault: () => true, isAttributeDefault: () => true,
  };
}

function createFakeHeadless(lines: string[], writes: string[] = []): HeadlessCtor {
  return class FakeHeadless {
    readonly cols: number;
    readonly rows: number;
    readonly buffer: {
      readonly active: ReturnType<typeof makeBuf>;
      readonly normal: ReturnType<typeof makeBuf>;
      readonly alternate: ReturnType<typeof makeBuf>;
    };
    constructor(opts: { cols: number; rows: number }) {
      this.cols = opts.cols;
      this.rows = opts.rows;
      const normal = makeBuf('normal', lines);
      const alternate = makeBuf('alternate', []);
      this.buffer = { active: normal, normal, alternate };
    }
    write(data: string, cb?: () => void) { writes.push(data); cb?.(); }
    resize() {}
    dispose() {}
  };
}

function makeBuf(type: 'normal' | 'alternate', lines: string[]) {
  return {
    type, viewportY: 0, baseY: 0, cursorX: 0, cursorY: 0, length: lines.length,
    getNullCell: () => makeCell(''),
    getLine: (y: number) =>
      lines[y] === undefined
        ? undefined
        : {
            isWrapped: false,
            translateToString: () => lines[y]!,
            getCell: (x: number) => (x < lines[y]!.length ? makeCell(lines[y]![x]!) : makeCell('')),
          },
  };
}

describe('workstation/terminal screen-shadow, cli-question, reply-filter, reclaim', () => {

  it('preserves every split reset across a snapshot for the engine and viewer', async () => {
    const unfinished = '\x1b[31';
    const start = '\x1b[?25lhere' + unfinished;
    const whole: string[] = [];
    const reference = new ScreenShadow(createFakeHeadless(['here'], whole), 80, 2);
    reference.feed(1, start + marker + 'end');
    const expected = await reference.snapshot();
    reference.dispose();
    for (let i = 1; i < marker.length; i++) {
      const writes: string[] = [];
      const shadow = new ScreenShadow(createFakeHeadless(['here'], writes), 80, 2);
      shadow.feed(1, start + marker.slice(0, i));
      const frame = await shadow.snapshot();
      const rest = marker.slice(i) + 'end';
      expect(frame).toMatchObject({ seq: 1, tail: unfinished + marker.slice(0, i) });
      expect(composeScreenPaint(frame) + rest).toContain('\x1b[?2026l' + unfinished + marker + 'end');
      shadow.feed(2, rest);
      expect(await shadow.snapshot()).toEqual({ ...expected, seq: 2 });
      expect(writes.join('')).toBe(whole.join(''));
      shadow.dispose();
    }
  });

  it('enforces injected HeadlessCtor and boundedTerminalPaint', async () => {
    const fake = createFakeHeadless(['hello world']);
    const frame = await frameFromRetained('hello world', 1, 80, 24, undefined, fake);
    expect(frame?.normal[0]).toContain('hello world');
    expect(boundedTerminalPaint({ frame: frame!, latestSeq: 1 })).toBeUndefined();
    expect(boundedTerminalPaint({ frame: { ...frame!, coverage: 'complete' }, latestSeq: 1 })?.seq).toBe(1);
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
