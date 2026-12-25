import { describe, expect, it } from 'vitest';
import { createApprover, openOwnerTerminal, ownerAbsent, parentsOf, type OwnerTerminal } from '../../../../src/workstation/agent-terminal/approval/index.js';
import type { Preview } from '../../../../src/workstation/agent-terminal/types.js';

const edit: Preview = { hand: 'edit', verb: 'edit', target: 'a.ts', detail: '+1 -1', diff: '-a\n+b', asks: 'edit', space: 'closed', network: false, gitWrite: false, turn: 't1' };
const reading: Preview = { hand: 'read', verb: 'read', target: 'a.ts', asks: 'nothing', space: 'closed', network: false, gitWrite: false };

/** `answers` are typed after each question; `early` is typed before it. */
const owner = (answers: (string | null)[], early: string[] = []) => {
  const seen = { text: '', questions: 0, open: 0, mostOpen: 0 };
  const openTerminal = (): OwnerTerminal => {
    let waiting = [...early];
    seen.open += 1;
    seen.mostOpen = Math.max(seen.mostOpen, seen.open);
    return {
      write: (text) => { seen.text += text; },
      forget: () => { waiting = []; },
      async readLine() { await Promise.resolve(); if (waiting.length > 0) return waiting[0]!; seen.questions += 1; return answers.shift() ?? null; },
      close: () => { seen.open -= 1; },
    };
  };
  const approver = createApprover({ canAsk: true, openTerminal });
  return { seen, ask: (preview: Preview, signal = new AbortController().signal) => approver.ask(preview, signal) };
};

describe('stp approval', () => {
  it('lets a reading pass without a question, and nothing that hides behind one', async () => {
    const { ask, seen } = owner([]);
    expect(await ask(reading)).toEqual({ allow: true, space: 'closed', network: false, gitWrite: false });
    for (const more of [{ network: true }, { gitWrite: true }, { diff: '+a' }]) expect((await ask({ ...reading, ...more })).allow).toBe(false);
    expect(seen.questions).toBe(0);
  });

  it('accepts one edit, refuses it, or accepts all edits of this turn only', async () => {
    const { ask, seen } = owner(['y', 'n', 'a', 'n']);
    expect((await ask(edit)).allow).toBe(true);
    expect((await ask(edit)).allow).toBe(false);
    expect((await ask(edit)).allow).toBe(true);
    expect((await ask({ ...edit, target: 'b.ts', diff: '-x\n+z' })).allow).toBe(true);
    expect(seen.questions).toBe(3);
    expect(seen.text).toContain('+z');
    expect((await ask({ ...edit, turn: 't2' })).allow).toBe(false);
    expect(seen.questions).toBe(4);
  });

  it('requires a turn before it can approve all edits', async () => {
    const { ask, seen } = owner(['a']);
    expect((await ask({ ...edit, turn: undefined })).allow).toBe(false);
    expect(seen.questions).toBe(1);
  });

  it('refuses an empty or unexpected answer and the end of the input', async () => {
    for (const answer of ['', ' ', 'n', 'x', 'yy', 'no', null]) expect((await owner([answer]).ask(edit)).allow, String(answer)).toBe(false);
  });

  it('ignores what was typed before the question', async () => {
    expect((await owner(['n'], ['y']).ask(edit)).allow).toBe(false);
  });

  it('shows the entire edit and makes hidden characters visible', async () => {
    const { ask, seen } = owner(['y']);
    const diff = `+a\u001b[2J${'x'.repeat(1900)}`;
    await ask({ ...edit, target: 'a\u202e.ts', diff });
    expect(seen.text).toContain('a<U+202E>.ts');
    expect(seen.text).toContain('+a<U+001B>[2J' + 'x'.repeat(1900));
  });

  it('asks one question at a time', async () => {
    const { ask, seen } = owner(['y', 'n']), both = await Promise.all([ask(edit), ask({ ...edit, target: 'other' })]);
    expect(both.map((verdict) => verdict.allow)).toEqual([true, false]);
    expect(seen.mostOpen).toBe(1);
  });

  it('refuses when nobody can answer, when the call was refused, and without a terminal', async () => {
    let opened = 0;
    const nobody = createApprover({ canAsk: false, openTerminal: () => { opened += 1; throw new Error('none'); } }), signal = new AbortController().signal;
    expect((await nobody.ask(edit, signal)).allow).toBe(false);
    expect((await nobody.ask(reading, signal)).allow).toBe(true);
    expect(opened).toBe(0);
    const broken = createApprover({ canAsk: true, openTerminal: () => { throw new Error('no /dev/tty'); } });
    expect((await broken.ask(edit, signal)).allow).toBe(false);
    expect((await owner(['y']).ask({ ...edit, refusal: 'too long' })).allow).toBe(false);
  });

  it('refuses after a stop, even when a yes arrives with it', async () => {
    const stop = new AbortController(), approver = createApprover({ canAsk: true, openTerminal: () => ({
      write: () => undefined, forget: () => undefined, close: () => undefined, async readLine() { stop.abort(); return 'y'; } }) });
    expect((await approver.ask(edit, stop.signal)).allow).toBe(false);
    expect((await owner(['y']).ask(edit, AbortSignal.abort())).allow).toBe(false);
  });
});

describe('stp approval: the terminal of the owner', () => {
  const keyboard = (raw: boolean) => {
    const log: string[] = [];
    return { log, isTTY: true, isRaw: raw, setRawMode: (on: boolean) => log.push(on ? 'raw' : 'line'), isPaused: () => false, pause: () => log.push('pause'), resume: () => log.push('resume') };
  };

  it('takes the keyboard for the question, drops a line without its Enter, and gives it back', async () => {
    const keys = keyboard(true), lines = [null, 'y'];
    const terminal = openOwnerTerminal(() => ({ write: () => undefined, flushTypeAhead: () => { keys.log.push('flush'); }, close: () => { keys.log.push('close'); },
      readLine: async (ms) => { const line = lines.shift()!; if (line === null) await new Promise((done) => { setTimeout(done, ms); }); return line; } }), keys);
    await terminal.forget();
    expect(await terminal.readLine(new AbortController().signal)).toBe('y');
    await terminal.close();
    expect(keys.log).toEqual(['pause', 'line', 'raw', 'flush', 'line', 'close', 'raw', 'resume']);
  });

  it('ends at the end of the input and at a stop', async () => {
    const open = (readLine: (ms: number) => Promise<string | null>) => openOwnerTerminal(() => ({ write: () => undefined, flushTypeAhead: () => undefined, readLine }), keyboard(false));
    expect(await open(async () => null).readLine(new AbortController().signal)).toBeNull();
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 50);
    expect(await open((ms) => new Promise((done) => { setTimeout(() => done(null), ms); })).readLine(stop.signal)).toBeNull();
  });
});

describe('stp approval: is the owner there', () => {
  const here = { env: {}, inputIsTerminal: true, outputIsTerminal: true, parents: ['bash', 'tmux: server', 'systemd'] };
  it('needs a terminal and no agent above', () => {
    expect(ownerAbsent(here)).toBeNull();
    expect(ownerAbsent({ ...here, inputIsTerminal: false })).toBe('no terminal');
    expect(ownerAbsent({ ...here, outputIsTerminal: false })).toBe('no terminal');
    expect(ownerAbsent({ ...here, env: { CLAUDECODE: '1' } })).toContain('CLAUDECODE is set');
    expect(ownerAbsent({ ...here, parents: ['bash', 'node', 'codex'] })).toContain('another agent (codex)');
    expect(ownerAbsent({ ...here, env: { H2A_SESSION_CLASS: 'shell' } })).toBeNull();
    expect(parentsOf().length).toBeGreaterThan(0);
  });
});
