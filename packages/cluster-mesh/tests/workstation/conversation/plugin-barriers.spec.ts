// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compileFunction } from 'node:vm';
import ts from 'typescript';
import { beforeAll, expect, it, vi } from 'vitest';
import { fakeClaude, fixtureGrant, SESSION, temporaryFolder } from './fixtures.js';
import { host, modulePath, piece } from './plugin-host.js';

// Instrument the shipped source in memory. Keep short circuits and operand
// evaluation intact, including host calls that throw or return rejected promises.
// Each occurrence in a control run gets its own replay with exactly one pause.
const source = readFileSync(modulePath, 'utf8');
const file = ts.createSourceFile('register.js', source, ts.ScriptTarget.Latest, true);
const sites: string[] = [];
const edits: { pos: number; text: string }[] = [];
function visit(node: ts.Node) {
  if (ts.isAwaitExpression(node)) {
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart());
    const id = sites.push(`${line + 1}:${character + 1} ${node.getText().split('\n')[0]}`) - 1;
    edits.push({ pos: node.expression.getStart(), text: `barrier(${id}, ` }, { pos: node.end, text: ')' });
  }
  ts.forEachChild(node, visit);
}
visit(file);
const instrumented = edits.sort((a, b) => b.pos - a.pos).reduce((s, { pos, text }) =>
  s.slice(0, pos) + text + s.slice(pos), source);
const load = compileFunction(instrumented.replace('export function register', 'function register') +
  '\nreturn register', ['barrier']);

const renewed = 'b'.repeat(64);
const tool = { kind: 'tool', index: 1 };
const cases = ['preview', 'notice', 'offer', 'duplicate', 'answer', 'question', 'retry', 'cleanup', 'pane'] as const;
type Scenario = typeof cases[number];
type Pause = { scenario: Scenario; occurrence: number };
const coverage = sites.map((): Pause[] => []);

async function exercise(scenario: Scenario, target?: number, occurrence?: number) {
  const hits = new Map<number, number>();
  let armed = false, paused = false;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const register = load((id: number, value: unknown) => {
    if (!armed) return value;
    const n = (hits.get(id) ?? 0) + 1;
    hits.set(id, n);
    if (target === undefined) coverage[id]!.push({ scenario, occurrence: n });
    if (id !== target || n !== occurrence) return value;
    return Promise.resolve(value).finally(() => { paused = true; return blocked; });
  });
  const { HOME } = fakeClaude([]).env;
  const root = join(HOME, '.config');
  const h = host(-1, false, root, register);
  h.engine.env.get = async key => key === 'HOME' ? HOME : undefined;
  h.ask(true);
  const attempts: string[] = [];
  const ids: Record<string, string[]> = { [fixtureGrant]: [], [renewed]: [] };
  const write = h.engine.fs.write;
  h.engine.fs.write = async (path, raw, options) => {
    if (path.startsWith(h.dir + '/')) {
      const { grant, asks } = JSON.parse(raw);
      attempts.push(grant);
      if (asks?.[0].id) ids[grant]!.push(asks[0].id);
    }
    return write(path, raw, options);
  };
  const workspace = temporaryFolder();
  const ambiguous = scenario === 'duplicate' || scenario === 'answer';
  const interactive = scenario === 'offer' || scenario === 'question' || ambiguous;
  const published = () => existsSync(h.file('ask'));
  let id = '';
  function answer() {
    id = h.read('ask').asks[0].id;
    expect(id).toBeTruthy();
    const digest = createHash('sha256').update(JSON.stringify({ command: 'ls' })).digest('hex');
    writeFileSync(h.file(id + '.answer'), JSON.stringify({ v: 2, id, digest, decision: 'allow',
      expiresAtMs: h.now() + 60_000 }));
    utimesSync(h.file(id + '.answer'), new Date(h.now()), new Date(h.now()));
  }
  if (interactive) {
    const run = h.engine.process.run;
    h.engine.process.run = async argv => argv[0] === '/usr/bin/env' ? run(argv) :
      { exitCode: 0, stderr: '', stdout: 'no' };
    Object.assign(h.engine.session, {
      cwd: async () => workspace, surfaces: async () => ['terminal'],
      info: async () => ({ promptId: 'prompt-1', state: { status: 'waiting', waitingFor: 'permission prompt' } }),
    });
    Object.assign(h.engine, {
      state: { get: async () => ({ value: { directories: [] } }) },
      settings: { read: async () => ({ enabled: true }) },
    });
    h.start(workspace, true);
    await h.advance(0);
    if (scenario === 'answer') {
      h.permission();
      h.state();
      await vi.waitFor(() => expect(published()).toBe(true), { interval: 1 });
      answer();
    }
  }
  if (scenario === 'retry') {
    await h.run([piece('old '), tool], undefined, 'end');
    h.withdraw();
    h.ask();
    h.faults.add('rename');
  }
  // A digest runs outside the manual clock. The next look waits for it.
  const look = async () => {
    await vi.waitFor(() => expect(h.timers.length).toBeGreaterThan(0), { interval: 1 });
    await h.advance(1000);
    await vi.waitFor(() => expect(paused || published()).toBe(true), { interval: 1 });
  };
  if (scenario === 'cleanup') h.afterRename(h.detach);
  if (scenario === 'preview') writeFileSync(h.file('part'), 'occupied');

  armed = true;
  const claimed = () => existsSync(h.file(id + '.taking')) || existsSync(h.file(id + '.taken'));
  const offered = () => published() && h.read('ask').asks.some((a: { id?: string }) => a.id);
  let committed = false;
  try {
    if (scenario === 'preview') {
      // The tool and EOF must reach the engine with the barrier still closed.
      expect(await h.run([piece('old '), tool], undefined, 'end')).toEqual([0, 1]);
    } else if (scenario === 'pane') {
      const folder = join(root, 'sentropic', 'pane');
      mkdirSync(folder);
      const stale = join(folder, SESSION + '.part');
      writeFileSync(stale, '');
      utimesSync(stale, 1, 1);
      for (const event of ['session.start', 'classic.Stop', 'session.measure', 'session.end']) {
        expect(h.fire(event, { sessionId: SESSION })).toEqual({ received: [true], unchanged: true });
      }
    } else if (scenario === 'answer') {
      await h.advance(100);
    } else if (scenario === 'question') {
      // Asked while nobody reads. A later page can answer while its child is held.
      h.detach();
      const input = { questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A', description: '' }] }] };
      h.permission({ tool_name: 'AskUserQuestion', tool_input: input });
      h.state();
      await h.advance(0);
      h.ask(true);
      await look();
      await h.advance(1000);
    } else {
      expect(h.permission()).toEqual({ received: [true], unchanged: !interactive });
      expect(h.state()).toEqual({ received: [true], unchanged: true });
      if (interactive) await vi.waitFor(() => expect(paused || published()).toBe(true), { interval: 1 });
    }
    await h.advance(0);
    armed = false;
    if (scenario === 'question') {
      // Settle the recorded child read. Its replacement stays open outside the replay.
      h.children[0]!.exit(0);
      await h.advance(0);
    }
    if (target === undefined) {
      if (scenario === 'answer') expect(await h.reply()).toEqual({ decision: { behavior: 'allow' } });
      if (scenario === 'preview') expect(h.read()).toMatchObject({ text: 'old ', end: true });
      if (scenario === 'offer' || scenario === 'question') expect(h.read('ask').asks[0].id).toBeTruthy();
      if (scenario === 'question') {
        h.state('busy');
        await h.advance(0);
        expect(await h.reply()).toEqual({});
      }
      return;
    }
    expect(paused, `${scenario} #${occurrence}`).toBe(true);
    if (ambiguous) {
      if (scenario === 'duplicate' && offered()) answer();
      // The host rename is the take. Once issued it may already be visible
      // while its promise is pending. No later take may start after dispatch.
      committed = claimed();
      const previous = h.reply();
      h.permission();
      await h.advance(100);
      expect(await Promise.all([previous, h.reply()])).toEqual([{}, {}]);
      expect(offered()).toBe(false);
    } else {
      h.afterRename(() => {});
      h.withdraw();
      h.ask(true, renewed);
    }
  } finally { release(); }
  await h.advance(0);
  await h.advance(1000);
  if (ambiguous) {
    expect(claimed()).toBe(committed);
    expect(existsSync(h.file(id + '.taken'))).toBe(false);
    expect(offered()).toBe(false);
  } else if (scenario === 'question') {
    // The open question goes to the new agreement alone, under an id of its own.
    await look();
    await vi.waitFor(() => expect(offered()).toBe(true), { interval: 1 });
    expect(h.read('ask')).toMatchObject({ grant: renewed, asks: [{ id: ids[renewed]![0] }] });
    expect(new Set(ids[renewed]).size).toBe(1);
    expect(ids[fixtureGrant]).not.toContain(ids[renewed]![0]);
    expect(attempts.lastIndexOf(fixtureGrant)).toBeLessThan(attempts.indexOf(renewed));
    h.state('busy');
    await h.advance(0);
    expect(published()).toBe(false);
    expect(await h.reply()).toEqual({});
  } else {
    expect(attempts.every(grant => grant === fixtureGrant)).toBe(true);
    expect(published() || existsSync(h.file('live'))).toBe(false);
    h.state('busy');
    await h.advance(0);
    await h.run([piece('new '), tool], undefined, 'end');
    expect(h.read()).toMatchObject({ grant: renewed, text: 'new ', end: true });
  }
}

beforeAll(async () => {
  for (const scenario of cases) await exercise(scenario);
});

it.each(sites.map((label, id) => ({ label, id })))('holds the hook at $label', async ({ id }) => {
  const pauses = coverage[id]!;
  expect(pauses.length, 'Unexercised await. Add a scenario reaching it.').toBeGreaterThan(0);
  for (const { scenario, occurrence } of pauses) await exercise(scenario, id, occurrence);
});

it.each(['first consent', 'renewal', 'same tick', 'clock failure'])(
  'stamps before yielding the first piece and drops uncertain evidence on %s', async why => {
    const h = host();
    if (why !== 'first consent') h.ask(true);
    if (why === 'clock failure') h.setClock(() => { throw new Error('unavailable'); });
    h.afterYield(async index => {
      if (index || why === 'clock failure') return;
      if (why !== 'same tick') await h.advance(200);
      h.ask(true, renewed);
    });
    expect(await h.run([piece('old '), tool], undefined, 'end')).toEqual([0, 1]);
    expect(h.calls).not.toContain('text');
    expect(h.calls).not.toContain('write');
  });

it.each(['first consent', 'renewal', 'same digest', 'same tick', 'clock failure'])(
  'stamps permission dispatch before its first microtask on %s', async why => {
    const h = host();
    if (why !== 'first consent') h.ask(true);
    let now = h.now();
    h.setClock(() => now);
    if (why === 'clock failure') now = NaN;
    expect(h.permission()).toEqual({ received: [true], unchanged: true });
    if (why !== 'clock failure') {
      if (why !== 'same tick') now += 200;
      const grant = why === 'same digest' ? fixtureGrant : renewed;
      writeFileSync(h.file('next'), grant + '?', { mode: 0o600 });
      renameSync(h.file('next'), h.file('want'));
      utimesSync(h.file('want'), new Date(now), new Date(now));
      writeFileSync(h.file('lease'), '', { mode: 0o600 });
      utimesSync(h.file('lease'), new Date(now), new Date(now));
      now++;
    }
    h.state();
    await h.advance(0);
    expect(h.calls).not.toContain('tool_name');
    expect(h.calls).not.toContain('tool_input');
    expect(h.calls).not.toContain('write');
  });

it.each(['preview', 'permission'])('rejects changed marker versions even at identical size and mtime for %s', async kind => {
  const h = host();
  h.ask(true);
  const stat = h.engine.fs.stat;
  const read = h.engine.fs.read;
  let replaced = false;
  h.engine.fs.stat = async (path, options) => {
    const result = await stat(path, options);
    return path === h.file('want') ? { ...result, version: replaced ? 2 : 1 } : result;
  };
  h.engine.fs.read = async path => {
    if (path !== h.file('want')) return read(path);
    replaced = true;
    return renewed + '?';
  };
  if (kind === 'preview') await h.run([piece('old '), tool], undefined, 'end');
  else { h.permission(); h.state(); }
  await h.advance(0);
  expect(replaced).toBe(true);
  expect(h.calls).not.toContain('text');
  expect(h.calls).not.toContain('tool_name');
  expect(h.calls).not.toContain('write');
});

// The implicit for-await suspension belongs to the engine. Change the
// revision while it is producing the next piece of an admitted prefix.
it.each([1, 2])('drops the prefix on renewal during the engine pull at index %i', async index => {
  const h = host();
  h.ask(true);
  h.beforePiece(async i => {
    if (i !== index) return;
    expect(h.read().grant).toBe(fixtureGrant);
    h.withdraw();
    await h.advance(200);
    h.ask(true, renewed);
  });
  expect(await h.run([piece('old '), piece('tail '), tool], undefined, 'end')).toEqual([0, 1, 2]);
  expect(existsSync(h.file('live'))).toBe(false);
  await h.run([piece('fresh ')]);
  expect(h.read()).toMatchObject({ grant: renewed, text: 'fresh ' });
});
