import { existsSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import * as control from '../../../src/workstation/local/h2a/runtime/remote-agent/terminal-input.js';
import * as delivery from '../../../src/workstation/conversation/answers.js';
import { WaitNotices } from '../../../src/workstation/conversation/wait-notices.js';
import { shared, until } from './broker.js';
import { type FakeClaude, temporaryFolder, user } from './fixtures.js';
import { host } from './plugin-host.js';

const examples = JSON.parse(readFileSync(new URL('../../fixtures/ANSWER-EXAMPLES-PHONE-V2.json', import.meta.url), 'utf8'));

async function terminalHost(card = 'bash', why = '', earlier = {}, claude?: FakeClaude, args?: object) {
  const h = host(-1, false, claude && join(claude.env.HOME, '.config'));
  if (!claude) h.ask(true);
  if (why === 'paused') writeFileSync(join(h.dir, 'answers.off'), '');
  const root = why === 'session' ? h.dir : temporaryFolder();
  const directories = why === 'added' ? [{ path: h.dir + '/..' }] : [];
  const probe = h.engine.process.run;
  const run = vi.fn(async (_argv: string[], _options: object) => {
    if (why === 'silent') throw new Error('sandbox unavailable');
    return { exitCode: 0, stdout: why === 'writable' ? 'yes' : 'no', stderr: '' };
  });
  Object.assign(h.engine.session, {
    cwd: async () => root, surfaces: async () => why === 'print' ? [] : ['terminal'],
    info: async () => ({ promptId: 'prompt-1', state: { status: 'waiting', waitingFor: 'permission prompt' } }),
  });
  Object.assign(h.engine, {
    state: { get: async () => ({ value: { directories } }) },
    settings: { read: async () => ({ enabled: why !== 'off' }) },
    process: { hookEnv: async () => ({ CLAUDE_PID: String(claude?.pid ?? 41234), CLAUDE_PROJECT_DIR: root }),
      run: (argv: string[], options: object) => argv[0] === '/usr/bin/env' ? probe(argv) : run(argv, options) },
  });
  const { tool, input } = examples.cards[card].ask.asks[0];
  h.start(root, why !== 'print');
  await h.advance(0);
  const terminal = new AbortController();
  const ask = () => h.permission({ tool_name: tool, tool_input: args ?? input, cwd: root,
    ...(why === 'agent' ? { agent_id: 'child' } : {}), ...(why === 'mcp' ? { mcp_server: 'demo' } : {}) },
    Promise.resolve(earlier), terminal.signal);
  const advance = async () => { for (let i = 0; i < 8; i++) await h.advance(125); };
  const answer = (file: object, id: string) => writeFileSync(h.file(id + '.answer'),
    JSON.stringify({ ...file, id, expiresAtMs: h.now() + 60_000 }), { mode: 0o600 });
  return { h, advance, answer, run, ask, root, terminal };
}

async function trial(card = 'bash', why = '', earlier = {}, claude?: FakeClaude, args?: object) {
  const context = await terminalHost(card, why, earlier, claude, args);
  const { h, ask, advance } = context;
  ask();
  if (why === 'two') ask();
  const result = h.reply();
  claude?.setSession({ status: 'waiting', statusUpdatedAt: h.now(), waitingFor: 'input needed' });
  h.state();
  await vi.waitFor(() => expect(existsSync(h.file('ask'))).toBe(true), { interval: 5 });
  if (!claude) await advance();
  return { ...context, result };
}

const digestOf = (input: object) => createHash('sha256').update(JSON.stringify(input)).digest('hex');

it.each(examples.questionForms)('returns $name in the original question order', async ({ card, multiSelect, answers, expected }) => {
  const { input } = structuredClone(examples.cards[card].ask.asks[0]);
  if (multiSelect) input.questions[0].multiSelect = true;
  const { h, result, advance, answer } = await trial(card, '', {}, undefined, input);
  const { id } = h.read('ask').asks[0];
  answer({ v: 2, digest: digestOf(input), decision: 'allow', answers }, id);
  await advance();
  expect(await result).toEqual({ decision: { behavior: 'allow', updatedInput: { ...input,
    answers: Object.fromEntries(input.questions.map(({ question }: { question: string }, i: number) => [question, expected[i]])),
  } } });
  expect(existsSync(h.file(id + '.taken'))).toBe(true);
});

it.each([
  ['an unknown version', 'question', 3, [{ options: [0] }]],
  ['wrong count', 'twoQuestions', 2, [{ options: [0] }]],
  ['duplicate index', 'severalChoices', 2, [{ options: [0, 0] }]],
  ['out-of-range index', 'severalChoices', 2, [{ options: [0, 3] }]],
  ['two single-choice options', 'question', 2, [{ options: [0, 1] }]],
  ['words on a command', 'bash', 2, [{ options: [], words: 'Try this' }]],
  ['options and words together', 'severalChoices', 2, [{ options: [0], words: 'Try this' }]],
  ['empty answer', 'question', 2, [{ options: [] }]],
  ['blank free text', 'question', 2, [{ options: [], words: ' \t' }]],
  ['unknown answer field', 'question', 2, [{ options: [0], label: 'SQLite' }]],
] as const)('returns to the terminal for %s', async (_, card, v, answers) => {
  const { h, result, advance, answer } = await trial(card);
  const { id, input } = h.read('ask').asks[0];
  answer({ v, digest: digestOf(input), decision: 'allow', answers }, id);
  await advance();
  expect(await result).toEqual({});
  expect(existsSync(h.file(id + '.taken'))).toBe(false);
});

it('leaves a raw 0.55.2 v1 answer for the workstation to retract', async () => {
  const { h, result } = await trial();
  const { id, input } = h.read('ask').asks[0];
  const path = h.file(id + '.answer');
  writeFileSync(path, JSON.stringify({ v: 1, id, digest: digestOf(input), decision: 'allow' }), { mode: 0o600 });
  const stamp = new Date(h.now());
  utimesSync(path, stamp, stamp);
  await h.advance(100);
  expect(await result).toEqual({});
  expect(existsSync(path)).toBe(true);
});

it('refuses duplicate question texts or option labels even with a matching digest', async () => {
  for (const duplicate of ['text', 'label']) {
    const { input } = structuredClone(examples.cards.twoQuestions.ask.asks[0]);
    const [first, second] = input.questions;
    if (duplicate === 'text') second.question = first.question;
    else second.options[1].label = second.options[0].label;
    const { h, result, advance, answer } = await trial('twoQuestions', '', {}, undefined, input);
    const { id } = h.read('ask').asks[0];
    answer({ v: 2, digest: digestOf(input), decision: 'allow', answers: [{ options: [0] }, { options: [0] }] }, id);
    await advance();
    expect(await result).toEqual({});
    expect(existsSync(h.file(id + '.taken'))).toBe(false);
  }
});

it.each([1, 2].flatMap(stall => [true, false].map(waitFirst => ({ stall, waitFirst }))))(
  'counts both requests while marker read $stall is stalled (wait first = $waitFirst)', async ({ stall, waitFirst }) => {
    const { h, ask, answer } = await terminalHost();
    const { id } = examples.cards.bash.ask.asks[0];
    const allow = examples.answers[0].file.content;
    const uuid = vi.spyOn(crypto, 'randomUUID').mockReturnValue(id);
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const read = h.engine.fs.read;
    let calls = 0, paused = false;
    h.engine.fs.read = async path => {
      if (path === h.file('want') && ++calls === stall) {
        paused = true;
        await barrier;
      }
      return read(path);
    };
    try {
      if (waitFirst) h.state();
      ask();
      const first = h.reply();
      ask();
      const second = h.reply();
      if (!waitFirst) h.state();
      await h.advance(0);
      expect(paused).toBe(true);
      answer(allow, id);
      await h.advance(100);
      expect(await Promise.all([first, second])).toEqual([{}, {}]);
      expect(existsSync(h.file('ask'))).toBe(false);
      expect(existsSync(h.file(id + '.taken'))).toBe(false);
      expect(uuid).not.toHaveBeenCalled();
    } finally { release(); uuid.mockRestore(); }
    await h.advance(100);
    expect(h.read('ask').asks.map((r: { id?: string }) => r.id)).toEqual([undefined, undefined]);
    expect(existsSync(h.file(id + '.taken'))).toBe(false);
    h.state('busy');
    ask();
    h.state();
    await until(() => existsSync(h.file('ask')) && !!h.read('ask').asks[0].id);
    const fresh = h.read('ask').asks[0].id;
    expect(fresh).not.toBe(id);
    answer(allow, fresh);
    await h.advance(100);
    expect(await h.reply()).toEqual({ decision: { behavior: 'allow' } });
    expect(existsSync(h.file(fresh + '.taken'))).toBe(true);
  });

it('revokes an outstanding ID before a second dispatch can read the marker', async () => {
  const { h, ask, result, answer } = await trial();
  const { id } = h.read('ask').asks[0];
  answer(examples.answers[0].file.content, id);
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const read = h.engine.fs.read;
  let paused = false;
  h.engine.fs.read = async path => {
    if (path === h.file('want')) { paused = true; await barrier; }
    return read(path);
  };
  try {
    ask();
    await h.advance(100);
    expect(paused).toBe(true);
    expect(await Promise.all([result, h.reply()])).toEqual([{}, {}]);
    expect(existsSync(h.file('ask'))).toBe(false);
    expect(existsSync(h.file(id + '.taken'))).toBe(false);
  } finally { release(); }
  await h.advance(100);
  expect(h.read('ask').asks.every((r: { id?: string }) => !r.id)).toBe(true);
  expect(existsSync(h.file(id + '.answer'))).toBe(true);
});

it.each([
  { name: 'ExitPlanMode', card: 'plan', why: '' },
  { name: 'a child request', card: 'bash', why: 'agent' },
  { name: 'an MCP request', card: 'bash', why: 'mcp' },
])(
  'returns the native result for $name while the first directory stat is stalled', async ({ card, why }) => {
    const { h, ask, run } = await terminalHost(card, why);
    unlinkSync(h.file('want'));
    const stat = h.engine.fs.stat;
    let paused = false, release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    h.engine.fs.stat = async (path, options) => {
      if (!paused && path === h.dir) {
        paused = true;
        await barrier;
      }
      return stat(path, options);
    };
    const uuid = vi.spyOn(crypto, 'randomUUID');
    try {
      expect(ask().received).toEqual([true]);
      h.state();
      await h.advance(0);
      expect(paused).toBe(true);
      await h.advance(2000);
      expect(await Promise.race([h.reply(), 'pending'])).toEqual({});
      expect(readdirSync(h.dir)).toEqual([]);
      expect(h.early).toEqual([]);
      expect(uuid).not.toHaveBeenCalled();
    } finally {
      release();
      await h.advance(0);
      uuid.mockRestore();
    }
    expect(run).not.toHaveBeenCalled();
    expect(h.calls).not.toContain('tool_input');
    expect(readdirSync(h.dir)).toEqual([]);
  });

it.each(['prior decision', 'abort', 'reset', 'session end'])(
  'releases the native result on %s during a stalled first lookup', async why => {
    const prior = why === 'prior decision' ? { decision: { behavior: 'deny' } } : {};
    const { h, ask, terminal } = await terminalHost('bash', '', prior);
    const read = h.engine.fs.read;
    let paused = false, release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    h.engine.fs.read = async path => {
      paused = true;
      await barrier;
      return read(path);
    };
    try {
      expect(ask().received).toEqual([true]);
      h.state();
      await h.advance(0);
      expect(paused).toBe(true);
      if (why === 'abort') terminal.abort();
      if (why === 'reset') h.state('idle');
      if (why === 'session end') expect(h.fire('session.end', {}).unchanged).toBe(true);
      expect(await h.reply()).toEqual(prior);
    } finally { release(); }
    await h.advance(0);
    if (why === 'reset' || why === 'session end') {
      expect(h.calls).not.toContain('prompt_id');
      expect(h.calls).not.toContain('tool_input');
      expect(existsSync(h.file('ask'))).toBe(false);
    } else expect(h.read('ask').asks[0].id).toBeUndefined();
  });

it('each answer of the examples gives Claude its decision', async () => {
  for (const { card, file, claude } of examples.answers) {
    const { h, result, advance, answer, run } = await trial(card);
    const { pid, asks: [{ id }] } = h.read('ask');
    expect(pid).toBe(41234);
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    expect(run).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ sandbox: true }));
    answer(file.content, id);
    await advance();
    expect(existsSync(h.file(id + '.taken'))).toBe(true);
    expect(await result).toEqual({ decision: claude });
    expect(h.early).toEqual([]);
  }
});

it('no id for a sub-agent, two requests, claude -p, a folder of the session, a sandbox that can write or does not say', async () => {
  for (const why of ['agent', 'two', 'print', 'session', 'added', 'writable', 'silent']) {
    const { h } = await trial('bash', why);
    expect(h.read('ask').pid, why).toBe(41234);
    for (const ask of h.read('ask').asks) expect(ask.id, why).toBeUndefined();
    h.state('idle');
  }
});

it('an answer to A leaves B asked', async () => {
  const { h, advance, answer, ask } = await trial('bash', 'off');
  const a = h.read('ask').asks[0].id;
  h.state('busy');
  await advance();
  h.state();
  ask();
  await vi.waitFor(() => expect(existsSync(h.file('ask'))).toBe(true), { interval: 5 });
  await advance();
  const b = h.read('ask').asks[0].id;
  expect(b).not.toBe(a);
  answer(examples.answers[0].file.content, a);
  await advance();
  expect(h.read('ask').asks[0].id).toBe(b);
  answer({ ...examples.answers[0].file.content, digest: 'a'.repeat(64) }, b);
  await advance();
  expect(await h.reply()).toEqual({});
  expect(existsSync(h.file(a + '.answer')) && existsSync(h.file(b + '.answer'))).toBe(true);
  h.state('busy');
});

it('refuses an alias into the workspace during the private folder check with the sandbox off', async () => {
  const { h, result, advance, answer, root } = await trial('bash', 'off');
  const { id } = h.read('ask').asks[0];
  const info = h.engine.session.info;
  const stat = h.engine.fs.stat;
  vi.spyOn(h.engine.session, 'info').mockImplementationOnce(async () => {
    // The ordinary lease checks see the original path on both sides of this check.
    renameSync(h.dir, h.dir + '.saved');
    symlinkSync(root, h.dir);
    vi.spyOn(h.engine.fs, 'stat').mockImplementationOnce(async (...args) => {
      try { return await stat(...args); }
      finally { unlinkSync(h.dir); renameSync(h.dir + '.saved', h.dir); }
    });
    return info();
  });
  answer(examples.answers[0].file.content, id);
  await advance();
  expect(await result).toEqual({});
  expect(existsSync(h.file(id + '.answer'))).toBe(true);
});

it("the person's own hook comes first", async () => {
  const prior = { decision: { behavior: 'deny', message: 'no' } };
  const { h, result } = await trial('bash', '', prior);
  expect(await result).toEqual(prior);
  expect(h.read('ask').pid).toBe(41234);
  expect(h.read('ask').asks[0].id).toBeUndefined();
});

it.each(['terminal', 'paused'])('drops the phone choice when %s wins during the last sandbox check', async why => {
  const { h, result, advance, answer, run, terminal } = await trial();
  const { id } = h.read('ask').asks[0];
  run.mockImplementationOnce(async () => {
    if (why === 'terminal') terminal.abort();
    else writeFileSync(join(h.dir, 'answers.off'), '');
    return { exitCode: 0, stdout: 'no', stderr: '' };
  });
  answer(examples.answers[0].file.content, id);
  await advance();
  expect(await result).toEqual({});
  expect(existsSync(h.file(id + '.taken'))).toBe(false);
  expect(h.read(id + '.answer').decision).toBe('allow');
  await advance();
  expect(h.read('ask').asks[0].id).toBeUndefined();
});

it.each([['plan', ''], ['toolOutsideTheList', ''], ['bash', 'mcp'], ['bash', 'paused']])(
  'leaves %s (%s) in the terminal without holding the hook or offering an ID', async (card, why) => {
    const { h, result, run } = await trial(card, why);
    expect(await result).toEqual({});
    expect(h.read('ask').asks[0].id).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
  });

it.each([false, true])('releases a terminal request without a notice reader (text lease=%s)', async textLease => {
  const h = host();
  h.start(temporaryFolder(), true);
  await h.advance(0);
  if (textLease) h.ask();
  h.permission();
  h.state();
  await h.advance(0);
  expect(await h.reply()).toEqual({});
  expect(existsSync(h.file('ask'))).toBe(false);
  h.ask(true);
  await h.advance(1000);
  if (textLease) expect(h.read('ask').asks[0].id).toBeUndefined();
  else expect(existsSync(h.file('ask'))).toBe(false);
});

it('retires the pending hook when the terminal session ends without an idle transition', async () => {
  const { h, result, advance, answer } = await trial();
  const { id } = h.read('ask').asks[0];
  h.fire('session.end', { reason: 'clear' });
  await h.advance(0);
  expect(await result).toEqual({});
  answer(examples.answers[0].file.content, id);
  await advance();
  expect(existsSync(h.file(id + '.taken'))).toBe(false);
});

it('does not persist a permission even when the answer file asks for it', async () => {
  const { h, result, advance, answer } = await trial();
  const { id } = h.read('ask').asks[0];
  answer({ ...examples.answers[0].file.content, decision: 'allow-always' }, id);
  await advance();
  expect(await result).toEqual({});
  expect(existsSync(h.file(id + '.taken'))).toBe(false);
});

it('a second file finds nobody', async () => {
  const { h, advance, answer } = await trial();
  const { id } = h.read('ask').asks[0];
  answer(examples.answers[0].file.content, id);
  await advance();
  expect(h.read(id + '.taken').decision).toBe('allow');
  answer(examples.answers[1].file.content, id);
  await advance();
  expect(h.read(id + '.answer').decision).toBe('deny');
});

it('does not take a replacement while rechecking the sandbox', async () => {
  const { h, advance, answer, run } = await trial();
  const { id } = h.read('ask').asks[0];
  answer(examples.answers[0].file.content, id);
  run.mockImplementationOnce(async () => {
    answer(examples.answers[1].file.content, id);
    return { exitCode: 0, stdout: 'no', stderr: '' };
  });
  await advance();
  expect(existsSync(h.file(id + '.taken'))).toBe(false);
  expect(h.read(id + '.answer').decision).toBe('deny');
  expect(await h.reply()).toEqual({});
});

it('leaves an expired answer alone when the workstation cannot retract it', async () => {
  const { h, advance, answer, result } = await trial();
  const { id } = h.read('ask').asks[0];
  expect(id).toMatch(/^[a-f0-9-]{36}$/);
  answer(examples.answers[0].file.content, id);
  const expired = new Date(h.now() - examples.limits.takeMs);
  utimesSync(h.file(id + '.answer'), expired, expired);
  await advance();
  expect(existsSync(h.file(id + '.taken'))).toBe(false);
  expect(await result).toEqual({});
});

it.each([
  ['ended exactly now', (now: number) => now],
  ['already ended', (now: number) => now - 1],
  ['missing', () => undefined],
  ['zero', () => 0],
  ['negative', () => -1],
  ['fractional', (now: number) => now + 10_000.5],
  ['string', (now: number) => String(now + 10_000)],
  ['unsafe integer', () => Number.MAX_SAFE_INTEGER + 1],
] as const)('leaves the terminal decision to the user when the file deadline is %s', async (_, expiry) => {
  const { h, result } = await trial();
  const { id } = h.read('ask').asks[0];
  const now = h.now();
  writeFileSync(h.file(id + '.answer'), JSON.stringify({
    ...examples.answers[0].file.content, id, expiresAtMs: expiry(now),
  }), { mode: 0o600 });
  const stamp = new Date(now);
  utimesSync(h.file(id + '.answer'), stamp, stamp);
  h.setClock(() => now);
  await h.advance(100);
  expect(await result).toEqual({});
  expect(existsSync(h.file(id + '.answer'))).toBe(true);
  expect(existsSync(h.file(id + '.taking'))).toBe(false);
  expect(existsSync(h.file(id + '.taken'))).toBe(false);
});

it('leaves an answer unclaimed when its deadline passes during the final stat', async () => {
  const { h, result } = await trial();
  const { id } = h.read('ask').asks[0];
  const path = h.file(id + '.answer');
  const now = h.now();
  const expiresAtMs = now + 100;
  writeFileSync(path, JSON.stringify({ ...examples.answers[0].file.content, id, expiresAtMs }), { mode: 0o600 });
  utimesSync(path, new Date(now), new Date(now));
  let reads = 0;
  let wall = now;
  h.setClock(() => wall);
  const stat = h.engine.fs.stat;
  h.engine.fs.stat = async (...args) => {
    const info = await stat(...args);
    if (args[0] === path && ++reads === 2) wall = expiresAtMs;
    return info;
  };
  await h.advance(100);
  expect(await result).toEqual({});
  expect(reads).toBe(2);
  expect(existsSync(path)).toBe(true);
  expect(existsSync(h.file(id + '.taking'))).toBe(false);
});

it.each([
  ['the wall clock steps backward', -10],
  ['the claim reaches the file age limit', 2000],
] as const)('suppresses a claimed decision when %s', async (_, elapsed) => {
  const { h, answer, result } = await trial();
  const { id } = h.read('ask').asks[0];
  const now = h.now();
  answer(examples.answers[0].file.content, id);
  utimesSync(h.file(id + '.answer'), new Date(now), new Date(now));
  h.setClock(() => now);
  h.afterRename(() => {
    if (existsSync(h.file(id + '.taking'))) h.setClock(() => now + elapsed);
  });
  await h.advance(100);
  expect(await result).toEqual({});
  expect(existsSync(h.file(id + '.taking'))).toBe(true);
  expect(existsSync(h.file(id + '.taken'))).toBe(false);
});

it.each(['current', 'replaced', 'stale', 'expires during validation', 'wrong epoch', 'cut before take', 'cut after take'])(
  'answers only the displayed request during a terminal repair (%s)', async situation => {
    const validate = vi.fn(async () => true);
    const write = vi.fn();
    const port: control.TerminalControlPort = {
      async acquire(id, controllerId) {
        return { granted: true, lease: { role: 'controller', generation: 'g1', incarnation: 'i1', id, controllerId, epoch: 7 } };
      },
      validateRemoteOperation: validate, write, release: vi.fn(), close: vi.fn(), resize: vi.fn(), stopIfIncarnation: vi.fn(),
      state: async () => ({ ...native, holderKind: 'remote', controllerEpoch: 7, controlled: true }),
    };
    const { broker, sid, native, watch, claude, replay, readNativeInventory, catalogueNow } =
      await shared(true, 'demo', () => 100_000 + Math.floor(performance.now()), undefined, port);
    const events = () => broker.of('sx.event').map(e => e.payload.data);
    claude.append(user('u2', 'go', { promptId: 'prompt-1' }));
    watch();
    await until(() => events().length === 5);
    const { h, result } = await trial('question', 'off', {}, claude);
    await until(() => events().at(-1)?.status === 'approval_required');
    const { requestId, argsDigest } = events().at(-1)!.metadata;
    const address = { ch: 2, sid, generation: native.generation, incarnation: native.incarnation };
    const grantExpiresAtMs = Date.now() + 60_000;
    broker.say({ ...address, t: 'term.ctl', action: 'acquire', leaseExpiresAtMs: grantExpiresAtMs });
    await until(() => broker.of('term.ctl.state').length > 0 || broker.of('err').length > 0);
    expect(broker.of('err')).toEqual([]);
    expect(broker.of('term.ctl.state')).toMatchObject([{ state: 'granted', epoch: 7 }]);

    // Hold the final segment back throughout delivery. Ordinary typing is closed.
    native.latestSeq = 3;
    replay.gap = { fromSeq: 1, toSeq: 2 };
    replay.chunks.push({ seq: 3, data: 'z'.repeat(20_000) });
    broker.say({ t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 1, sendLimitBytes: 131072 });
    await until(() => broker.of('term.out').length === 1);
    expect(broker.of('term.out')[0]).toMatchObject({ segLast: false });
    broker.say({ ...address, t: 'term.in', epoch: 7, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: 'eA==' });
    await until(() => broker.of('term.in.ack').length === 1);
    expect(broker.of('term.in.ack')).toMatchObject([{ result: 'refused', reason: 'channel-not-ready' }]);

    const expire = () => {
      readNativeInventory.mockImplementation(() => new Promise(() => {}));
      catalogueNow.mockReturnValue(Date.now() + 10_000);
    };
    if (situation === 'stale') expire();
    if (situation === 'expires during validation') validate.mockImplementationOnce(async () => { expire(); return true; });
    const other = examples.cards.bash.ask.asks[0].id;
    if (situation === 'replaced') validate.mockImplementationOnce(async () => {
      const ask = h.read('ask');
      ask.asks[0].id = other;
      writeFileSync(h.file('ask'), JSON.stringify(ask));
      return true;
    });
    const sample = examples.answers.find((a: any) => a.record.answers);
    const attempt = vi.spyOn(delivery, 'deliver');
    try {
      broker.say({ ...sample.record, sid, requestId, argsDigest, grantExpiresAtMs, epoch: situation === 'wrong epoch' ? 8 : 7 });
      if (situation === 'stale') {
        broker.say({ ...address, t: 'term.in', epoch: 7, inSeq: 2, ackThrough: 1, origin: 'user', dataB64: 'Aw==' });
        await until(() => broker.of('term.in.ack').length === 2);
        expect(broker.of('term.in.ack')[1]).toMatchObject({ inSeq: 2, result: 'refused', reason: 'catalogue-stale' });
      }
      await until(() => attempt.mock.calls.length === 1);
      const outcome = attempt.mock.results[0]!.value;
      if (situation.startsWith('cut')) {
        await until(() => existsSync(h.file(requestId + '.answer')));
        if (situation === 'cut before take') {
          broker.cut();
          expect(await outcome).toEqual({ disposition: 'refused', reason: 'control-lost' });
          h.state('idle');
          await h.advance(125);
          expect(await result).toEqual({});
        } else {
          // Disconnect as the hook confirms the decision, before the workstation can send the receipt.
          h.afterRename(() => { if (existsSync(h.file(requestId + '.taken'))) broker.cut(); });
          await h.advance(Math.max(125, Date.now() - h.now()));
          expect(await result).toEqual({ decision: sample.claude });
          expect(await outcome).toEqual({ disposition: 'applied', reason: 'taken' });
        }
        expect(events().filter(e => e.status === 'delivery')).toEqual([]);
        expect(existsSync(h.file(requestId + '.answer'))).toBe(false);
        expect(existsSync(h.file(requestId + '.taken'))).toBe(false);
      } else if (situation === 'current') {
        await until(() => existsSync(h.file(requestId + '.answer')));
        await h.advance(Math.max(125, Date.now() - h.now()));
        expect(await result).toEqual({ decision: sample.claude });
        expect(await outcome).toEqual({ disposition: 'applied', reason: 'taken' });
      } else {
        expect(await outcome).toEqual({ disposition: 'refused', reason: situation === 'replaced' ? 'stale-request' : 'control-lost' });
        expect(validate).toHaveBeenCalledTimes(['stale', 'wrong epoch'].includes(situation) ? 0 : 1);
        for (const id of [requestId, other]) expect(existsSync(h.file(id + '.answer'))).toBe(false);
        h.state('idle');
      }
      expect(write).not.toHaveBeenCalled();
    } finally { attempt.mockRestore(); }
  });

it.each([
  { outcome: 'applies the option', superseded: false, expired: false },
  { outcome: 'claims the option before a second request supersedes it', superseded: true, expired: false },
  { outcome: 'claims the option just as the grant ends', superseded: false, expired: true },
])('reports the handoff when the hook $outcome', async ({ superseded, expired }) => {
  const create = control.createTerminalInput;
  const lease = vi.fn<control.TerminalInputModule['withChatLease']>(async (_ch, _record, dispatch) => {
    if (typeof dispatch !== 'function') return false;
    dispatch({} as control.TerminalControlLease, 60_000);
    return true;
  });
  const factory = vi.spyOn(control, 'createTerminalInput').mockImplementationOnce(options =>
    ({ ...create(options), withChatLease: lease }));
  try {
    const { broker, watch, sid, claude, client } = await shared(true);
    claude.append(user('u2', 'go', { promptId: 'prompt-1' }));
    watch();
    const events = () => broker.of('sx.event').map(e => e.payload.data);
    await until(() => events().length === 5);
    const { h, result } = await trial('question', 'off', {}, claude);
    await until(() => events().at(-1)?.status === 'approval_required');
    const { requestId, argsDigest, target } = events().at(-1)!.metadata;
    const sample = examples.answers.find((a: any) => a.record.answers);
    expect(target).toBe(examples.cards.question.record.payload.data.metadata.target);
    const grantExpiresAtMs = Date.now() + 60_000;
    broker.say({ ...sample.record, sid, requestId, argsDigest, grantExpiresAtMs });
    await until(() => existsSync(h.file(requestId + '.answer')));
    expect(lease).toHaveBeenCalledWith(2, { sid, epoch: 7, grantExpiresAtMs, operation: 'sx.permission',
      decision: 'allow-once' }, expect.any(Function));
    if (superseded) h.afterRename(() => {
      if (!existsSync(h.file(requestId + '.taking'))) return;
      h.afterRename(() => {});
      // The claim is visible before the rename continuation can return a decision.
      h.permission();
    });
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    const claim = h.file(requestId + '.taking');
    const confirmation = h.file(requestId + '.taken');
    const rename = h.engine.fs.rename;
    const current = WaitNotices.prototype.current;
    const observed = vi.spyOn(WaitNotices.prototype, 'current');
    if (expired) {
      h.engine.fs.rename = async (from, to) => {
        const result = await rename(from, to);
        if (to === claim) await stalled;
        return result;
      };
    } else if (!superseded) {
      h.engine.fs.rename = async (from, to) => {
        if (to === confirmation) await stalled;
        return rename(from, to);
      };
    }
    try {
      const expiresAtMs = JSON.parse(readFileSync(h.file(requestId + '.answer'), 'utf8')).expiresAtMs;
      const decision = result.then(reply => {
        if (!expired && !superseded) claude.setSession({ status: 'busy', statusUpdatedAt: h.now() });
        return reply;
      });
      const retraction = new Promise<void>(resolve => {
        observed.mockImplementation(function (this: WaitNotices, id, now) {
          const valid = current.call(this, id, now);
          if (id === requestId && !valid) resolve();
          return valid;
        });
      });
      await h.advance(Math.max(125, Date.now() - h.now()));
      if (expired) {
        expect(existsSync(claim)).toBe(true);
        expect(events().filter(event => event.status === 'delivery')).toEqual([]);
        h.setClock(() => expiresAtMs);
      } else if (!superseded) {
        expect(await decision).toEqual({ decision: sample.claude });
        await retraction;
        expect(existsSync(claim)).toBe(true);
        expect(events().filter(event => event.status === 'delivery')).toEqual([]);
      }
    } finally { observed.mockRestore(); release(); }
    expect(await result).toEqual(superseded || expired ? {} : { decision: sample.claude });
    if (expired) expect(existsSync(h.file(requestId + '.taken'))).toBe(false);
    if (superseded) {
      expect(h.reply()).not.toBe(result);
      expect(await h.reply()).toEqual({});
    }
    await vi.waitFor(() => expect(events().at(-1)?.status).toBe('delivery'), { timeout: 2500 });
    expect(events().at(-1)!.metadata).toEqual(superseded || expired
      ? { disposition: 'uncertain', reason: 'unproved', requestId }
      : { disposition: 'applied', reason: 'taken', requestId });
    expect(existsSync(claim)).toBe(false);
    expect(existsSync(confirmation)).toBe(false);
    expect(client.getState()).toBe('ready');
  } finally { factory.mockRestore(); }
});
