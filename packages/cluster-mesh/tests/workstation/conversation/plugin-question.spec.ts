// A question stays open until someone answers it, and the page is often opened because it waits.
import { existsSync, readdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { fixtureGrant, user } from './fixtures.js';
import { digestOf, examples, terminalHost } from './plugin-terminal.js';

const renewed = 'b'.repeat(64);
const state = (result: unknown) => Promise.race([result, 'open']);

/** A question on the terminal of a session that nobody reads yet. */
async function question(why = '') {
  const context = await terminalHost('question', why);
  const { h, ask } = context;
  h.detach();
  ask();
  const result = h.reply();
  h.state();
  await h.advance(0);
  h.calls.length = 0;
  /** The module looks once a second. A new id also waits for its digest, outside the manual clock. */
  const look = async () => {
    await h.advance(1000);
    return vi.waitFor(() => {
      const file = h.read('ask');
      expect(file.at).toBe(h.now());
      return file;
    }, { interval: 5 });
  };
  const choose = (id: string, option: number) => {
    const { input } = h.read('ask').asks[0];
    context.answer({ v: 2, digest: digestOf(input), decision: 'allow', answers: [{ options: [option] }] }, id);
    utimesSync(h.file(id + '.answer'), new Date(h.now()), new Date(h.now()));
    const { question: text, options } = input.questions[0];
    return { decision: { behavior: 'allow', updatedInput: { ...input, answers: { [text]: options[option].label } } } };
  };
  return { ...context, result, look, choose };
}

it('offers a question to the page that opens after it', async () => {
  const { h, result, look, choose } = await question();
  for (let i = 0; i < 5; i++) await h.advance(1000);
  h.ask(true);
  const { grant, asks: [{ id }] } = await look();
  expect(grant).toBe(fixtureGrant);
  expect(id).toMatch(/^[a-f0-9-]{36}$/);
  const decision = choose(id, 1);
  await h.advance(100);
  expect(await result).toEqual(decision);
  expect(existsSync(h.file(id + '.taken'))).toBe(true);
});

it.each([false, true])('neither writes nor makes an id while nobody reads the question (text lease=%s)', async lease => {
  const uuid = vi.spyOn(crypto, 'randomUUID');
  try {
    const { h, result, run } = await question();
    if (lease) h.ask();
    const before = readdirSync(h.dir);
    for (let i = 0; i < 5; i++) await h.advance(1000);
    expect(readdirSync(h.dir)).toEqual(before);
    for (const call of ['tool_input', 'write']) expect(h.calls).not.toContain(call);
    expect(run).not.toHaveBeenCalled();
    expect(uuid).not.toHaveBeenCalled();
    expect(await state(result)).toBe('open');
  } finally { uuid.mockRestore(); }
});

it('holds a question past the ten seconds of a hook, for a page that opens much later', async () => {
  const { h, result, look, choose } = await question();
  await h.advance(600_000);
  h.ask(true);
  const { id } = (await look()).asks[0];
  for (let i = 0; i < 12; i++) {
    await h.advance(5000);
    h.ask(true); // The open page renews its lease.
  }
  expect((await look()).asks[0].id).toBe(id);
  const decision = choose(id, 1);
  await h.advance(100);
  expect(await result).toEqual(decision);
  expect(h.children.map(child => child.alive)).toEqual([false]);
});

it('renews the silent child after an hour and stops it when the terminal answers', async () => {
  const { h, result } = await question();
  await h.advance(3_600_000);
  expect(h.children.map(child => child.alive)).toEqual([false, true]);
  expect(h.children[1]!.argv).toEqual(['/usr/bin/env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'sleep', '3600']);
  expect(await state(result)).toBe('open');
  h.state('busy');
  await h.advance(0);
  expect(await result).toEqual({});
  expect(h.children.map(child => child.alive)).toEqual([false, false]);
});

it.each(['before', 'after'].flatMap(phase => ['exit', 'spawn', 'read'].map(failure => [phase, failure])))(
  'keeps only a read-only notice when the child fails %s the offer (%s)', async (phase, failure) => {
    const { h, ask, answer } = await terminalHost('question');
    const fail = () => {
      const child = h.children.at(-1);
      if (failure === 'spawn') {
        h.faults.add('spawn');
        child?.exit(0); // Refuse the next spawn if a child is already running.
      } else if (failure === 'exit') child!.exit(1);
      else child!.failRead();
    };
    if (phase === 'before') {
      if (failure === 'spawn') fail();
      else {
        const spawn = h.engine.process.spawn;
        h.engine.process.spawn = options => {
          const child = spawn(options);
          fail();
          return child;
        };
      }
    }
    ask();
    const result = h.reply();
    h.state();
    let oldId: string | undefined;
    if (phase === 'after') {
      const { id, input } = await vi.waitFor(() => {
        const card = h.read('ask').asks[0];
        expect(card.id).toBeTruthy();
        return card;
      }, { interval: 5 });
      oldId = id;
      answer({ v: 2, digest: digestOf(input), decision: 'allow', answers: [{ options: [0] }] }, id);
      utimesSync(h.file(id + '.answer'), new Date(h.now()), new Date(h.now()));
      fail();
    }
    await h.advance(0);
    expect(await state(result)).toEqual({});
    const { asks: [notice] } = h.read('ask');
    expect(notice).toMatchObject({ tool: 'AskUserQuestion', input: examples.cards.question.ask.asks[0].input });
    expect(notice.id).toBeUndefined();
    expect(h.children.every(child => !child.alive)).toBe(true);
    await h.advance(1000);
    expect(h.read('ask').asks[0].id).toBeUndefined();
    if (oldId) expect(existsSync(h.file(oldId + '.taken'))).toBe(false);
  });

it('withdraws an offer while its rename is still returning from the host', async () => {
  const { h, ask } = await terminalHost('question');
  const rename = h.engine.fs.rename;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  h.engine.fs.rename = async (from, to) => {
    const result = await rename(from, to);
    if (to === h.file('ask')) await pending;
    return result;
  };
  ask();
  const result = h.reply();
  h.state();
  try {
    await vi.waitFor(() => expect(h.read('ask').asks[0].id).toBeTruthy(), { interval: 5 });
    h.children[0]!.exit(1);
    await h.advance(0);
    expect(await state(result)).toEqual({});
    expect(existsSync(h.file('ask'))).toBe(false);
  } finally { release(); }
  await h.advance(0);
  expect(h.read('ask').asks[0].id).toBeUndefined();
});

it('removes a cancelled offer installed by a pending rename without waiting for a reader check', async () => {
  const { h, ask } = await terminalHost('question');
  const { rename, stat } = h.engine.fs;
  let pending = false, installed = false;
  let install!: () => void, resume!: () => void;
  const beforeInstall = new Promise<void>(resolve => { install = resolve; });
  const readerCheck = new Promise<void>(resolve => { resume = resolve; });
  h.engine.fs.rename = async (from, to) => {
    if (to !== h.file('ask') || pending) return rename(from, to);
    pending = true;
    await beforeInstall;
    const result = await rename(from, to);
    installed = true;
    return result;
  };
  h.engine.fs.stat = async (...args) => {
    if (installed && args[0] === h.dir) await readerCheck;
    return stat(...args);
  };
  ask();
  const result = h.reply();
  h.state();
  try {
    await vi.waitFor(() => expect(pending).toBe(true), { interval: 5 });
    h.children[0]!.exit(1);
    await h.advance(0);
    expect(await state(result)).toEqual({});
    expect(existsSync(h.file('ask'))).toBe(false);
    install();
    await h.advance(0);
    expect(installed).toBe(true);
    expect(existsSync(h.file('ask'))).toBe(false);
  } finally { install(); resume(); }
  await h.advance(0);
  expect(h.read('ask').asks[0].id).toBeUndefined();
});

it('keeps the id of an agreement and never lends it to the next one', async () => {
  const { h, result, look, choose } = await question();
  h.ask(true);
  const { id } = (await look()).asks[0];
  h.detach();
  await h.advance(1000);
  expect(readdirSync(h.dir)).toEqual([]);
  h.ask(true);
  expect((await look()).asks[0].id).toBe(id);
  h.ask(true, renewed);
  const next = await look();
  expect(next.grant).toBe(renewed);
  expect(next.asks[0].id).not.toBe(id);
  choose(id, 0);
  await look();
  expect(await state(result)).toBe('open');
  expect(existsSync(h.file(id + '.answer'))).toBe(true);
  const decision = choose(next.asks[0].id, 1);
  await h.advance(100);
  expect(await result).toEqual(decision);
});

it('keeps the question for the next reader when this one leaves with its answer', async () => {
  const { h, result, run, look, choose } = await question();
  h.ask(true);
  const { id } = (await look()).asks[0];
  choose(id, 0);
  run.mockImplementationOnce(async () => {
    h.detach();
    return { exitCode: 0, stdout: 'no', stderr: '' };
  });
  await h.advance(100);
  expect(await state(result)).toBe('open');
  unlinkSync(h.file(id + '.answer')); // The workstation takes it back as it leaves.
  h.ask(true);
  expect((await look()).asks[0].id).toBe(id);
  const decision = choose(id, 1);
  await h.advance(100);
  expect(await result).toEqual(decision);
});

it.each(['is not on the screen', 'is answered in the terminal', 'is followed by another request'])(
  'lets go of a question that %s', async why => {
    const { h, ask } = await terminalHost('question');
    h.detach();
    ask();
    const result = h.reply();
    if (why !== 'is not on the screen') h.state();
    await h.advance(0);
    await h.advance(999);
    expect(await state(result)).toBe('open');
    if (why === 'is answered in the terminal') h.state('busy');
    if (why === 'is followed by another request') ask();
    await h.advance(1);
    expect(await result).toEqual({});
    expect(h.children.map(child => child.alive)).toEqual([false]);
    h.ask(true);
    await h.advance(1000);
    expect(existsSync(h.file('ask'))).toBe(false);
  });

it.each(['agent', 'mcp', 'print'])('never holds the question of another conversation (%s)', async why => {
  const { h, result } = await question(why);
  expect(await result).toEqual({});
  expect(h.children).toEqual([]);
});

it('shows the question without an id once answers are stopped, and leaves it to the terminal', async () => {
  const { h, result, look } = await question();
  writeFileSync(join(h.dir, 'answers.off'), '');
  h.ask(true);
  expect((await look()).asks[0].id).toBeUndefined();
  expect(await result).toEqual({});
});

it.each([2, 3])('looks again, twice, when the probe of the process misses its half second (%i misses)', async misses => {
  const { h, result, look } = await question();
  const { run } = h.engine.process;
  h.engine.process.run = async (...args) => {
    if (args[0][0] === '/usr/bin/env' && misses-- > 0) throw new Error('timed out');
    return run(...args);
  };
  const recovers = misses === 2;
  h.ask(true);
  await h.advance(1000);
  await h.advance(1000);
  expect(existsSync(h.file('ask'))).toBe(false);
  if (recovers) expect((await look()).asks[0].id).toBeTruthy();
  else await h.advance(1000);
  expect(await state(result)).toEqual(recovers ? 'open' : {});
});

it.each(['clear', 'resume'])('answers in the new conversation after %s once its reader opens', async reason => {
  const { h, ask, answer, root } = await terminalHost('question');
  ask();
  const previous = h.reply();
  h.state();
  const { id: oldId } = await vi.waitFor(() => {
    const card = h.read('ask').asks[0];
    expect(card.id).toBeTruthy();
    return card;
  }, { interval: 5 });
  const oldOffer = h.file('ask');
  const oldReader = h.file('want');
  h.fire('session.end', { reason });
  await h.advance(0);
  expect(await previous).toEqual({});
  expect(existsSync(oldOffer)).toBe(false);
  expect(existsSync(oldReader)).toBe(true);

  const session = '99999999-2222-4333-8444-555555555555';
  const transcriptPath = join(root, session + '.jsonl');
  writeFileSync(transcriptPath, user('u2', 'New conversation', { sessionId: session }));
  h.switchSession(session, transcriptPath);
  h.submit({ cwd: root });
  ask();
  const result = h.reply();
  h.state();
  await h.advance(0);
  expect(await state(result)).toBe('open');
  expect(existsSync(h.file('ask'))).toBe(false);
  expect(existsSync(h.file('want'))).toBe(false);
  h.ask(true, renewed);
  await h.advance(1000);
  const { id, input } = await vi.waitFor(() => {
    const offer = h.read('ask');
    expect(offer).toMatchObject({ session, transcriptPath, grant: renewed });
    expect(offer.asks[0].id).toBeTruthy();
    expect(offer.asks[0].id).not.toBe(oldId);
    return offer.asks[0];
  }, { interval: 5 });
  answer({ v: 2, digest: digestOf(input), decision: 'allow', answers: [{ options: [1] }] }, id);
  utimesSync(h.file(id + '.answer'), new Date(h.now()), new Date(h.now()));
  await h.advance(100);
  const { question: text, options } = input.questions[0];
  expect(await result).toEqual({ decision: { behavior: 'allow', updatedInput: { ...input, answers: { [text]: options[1].label } } } });
  expect(existsSync(h.file(id + '.taken'))).toBe(true);

  h.state('busy');
  await h.advance(0);
  h.permission(); // A command still goes back to the terminal at once.
  expect(await h.reply()).toEqual({});
});

it('does not hold a question after the terminal session ends for another reason', async () => {
  const { h, ask } = await terminalHost('question');
  h.fire('session.end', { reason: 'other' });
  await h.advance(0);
  ask();
  h.state();
  expect(await h.reply()).toEqual({});
  expect(h.children).toEqual([]);
});
