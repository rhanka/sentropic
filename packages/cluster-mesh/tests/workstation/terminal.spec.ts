import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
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

function createFakeHeadless(lines: string[]): HeadlessCtor {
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
    write(_data: string, cb?: () => void) { cb?.(); }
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
  it('binds the complete line stream to K, independent of chunking and colour', async () => {
    const shadow = new ScreenShadow(createFakeHeadless(['here']), 80, 2);
    const digest = (text: string) => createHash('sha256').update(text).digest('hex');
    shadow.feed(1, 'first\r\nsecond\r');
    shadow.feed(2, '\n\x1b[32mth');
    shadow.feed(3, 'ird\x1b[0m');
    const first = shadow.snapshot();
    shadow.feed(4, '\r\nmore');
    expect((await first).lineDigest).toBe(digest('first\nsecond\nthird'));
    expect((await shadow.snapshot()).lineDigest).toBe(digest('first\nsecond\nthird\nmore'));
    shadow.dispose();
  });

  it.each(['resize', 'alternate', 'reset', 'rewrite', 'partial', 'missing'])(
    'cannot attest to every line after %s even if the grid looks unchanged', async loss => {
      const shadow = new ScreenShadow(createFakeHeadless(['here']), 80, 2);
      shadow.feed(1, 'first\r\n');
      if (loss === 'resize') {
        shadow.resize(80, 3);
        shadow.resize(80, 2);
      }
      if (loss === 'partial') shadow.feedPrefix('prefix');
      const change: Record<string, string> = { alternate: '\x1b[?1049hhidden\x1b[?1049l', reset: '\x1bc', rewrite: 'lost\r' };
      shadow.feed(loss === 'missing' ? 3 : 2, (change[loss] ?? '') + 'here');
      expect(await shadow.snapshot()).not.toHaveProperty('lineDigest');
      shadow.dispose();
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
