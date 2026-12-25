import { shared, until } from './broker.js';
import { mkdirSync, utimesSync, writeFileSync, chmodSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { host, piece } from './plugin-host.js';
import { fakeClaude, SESSION, temporaryFolder } from './fixtures.js';
import { preparePane, readPane, sweepPane } from '../../../src/workstation/conversation/pane-file.js';
import { pane } from '../../../src/workstation/conversation/pane.js';

it('publishes only private facts without a live text request and removes them at session end', async () => {
  const root = temporaryFolder();
  await preparePane({ XDG_CONFIG_HOME: root });
  expect(statSync(join(root, 'sentropic', 'pane')).mode & 0o777).toBe(0o700);
  const h = host(-1, false, root);
  const file = join(root, 'sentropic', 'pane', SESSION + '.json');
  const read = (pid = 4242) => readPane({ XDG_CONFIG_HOME: root }, SESSION, pid, '777');
  const fire = async (event: string, more = {}) => {
    expect(h.fire(event, { session_id: SESSION, ...more })).toEqual({ received: [true], unchanged: true });
    await h.advance(10);
  };
  h.start('/work', true);
  await h.advance(1);
  await h.run([piece('PRIVATE'), { kind: 'thinking', text: 'PRIVATE' }]);
  const first = (await read())!.piece;
  await h.run([piece('PRIVATE')]);
  expect((await read())!.piece).toBe(first);
  await fire('classic.Stop', { background_tasks: [{ command: 'PRIVATE' }], session_crons: ['PRIVATE'] });
  const reset = Math.floor(h.now() / 60000) * 60000 + 600000;
  h.setUsage(0);
  await fire('session.measure', { context: { percent: 15 }, rateLimits: [
    { kind: 'five_hour', percentUsed: 3.5, resetsAt: new Date(reset).toISOString(), account: 'PRIVATE' },
    { kind: 'PRIVATE', percentUsed: 5, resetsAt: new Date(reset).toISOString() },
  ] });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(file).size).toBeLessThan(500);
  expect(readFileSync(file, 'utf8')).not.toContain('PRIVATE');
  expect(JSON.parse(readFileSync(file, 'utf8'))).not.toHaveProperty('procStart');
  expect(await read(9999)).toBeUndefined();
  expect(pane({ status: 'shell', plugin: await read() })).toMatchObject({ activity: 'waiting_background',
    loop: 'armed', contextUsed: 0, quota: [{ kind: 'five_hour', used: 3.5, reset }] });
  h.faults.add('usage');
  await fire('session.measure', { context: { percent: 15 } });
  expect((await read())?.context).toBeUndefined();
  await fire('session.measure');
  expect((await read())?.context).toBe(0);
  await fire('classic.UserPromptSubmit', { prompt: 'PRIVATE' });
  expect((await read())?.tasks).toBeUndefined();
  expect((await read())?.crons).toBeUndefined();
  await fire('classic.PostCompact');
  expect((await read())?.context).toBe(0);
  h.setUsage();
  await fire('classic.Interrupt');
  expect(pane({ status: 'idle', plugin: await read() }).loop).toBe('armed');
  expect(pane({ status: 'idle', plugin: await read() }).activity).toBe('idle');
  await fire('session.measure', { context: {}, rateLimits: [] });
  expect(pane({ status: 'shell', plugin: await read() })).toEqual({ activity: 'waiting_background', loop: 'armed',
    lastProgressAt: Math.floor(first! / 60000) * 60000 });
  await fire('classic.StopFailure');
  expect((await read())?.failure).toBeGreaterThan(0);
  chmodSync(file, 0o644);
  expect(await read()).toBeUndefined();
  chmodSync(file, 0o600);
  await fire('classic.Stop'); // chmod changed the file version. Publish a new snapshot before ending.
  h.fire('session.end', { sessionId: SESSION });
  await h.advance(1);
  expect(existsSync(file)).toBe(false);
  expect(h.early).toEqual([]);
});

it('drops expired or invalid measures, keeps independent loop evidence and rejects stale commands', () => {
  const plugin = { mtimeMs: 1000, stop: 1000, tasks: 1, crons: 2, context: 101,
    quota: [{ kind: 'seven_day', used: 22, reset: 60000 }, { kind: 'other', used: 0, reset: 600000 }] };
  expect(pane({ status: 'busy', now: 90000, loop: 'suspended', plugin: { ...plugin, piece: 2000 } }))
    .toEqual({ activity: 'working', loop: 'suspended', lastProgressAt: 0 });
  expect(pane({ status: 'idle', plugin: { mtimeMs: 1, stop: 1, crons: 0 }, loop: 'none' }).loop).toBe('none');
  expect(pane({ status: 'idle', plugin: { mtimeMs: 1, stop: 1, crons: 0 } }).loop).toBeUndefined();
});

it('sends only projected facts through the consented summary and clears them on detach', async () => {
  const { broker, where } = await shared(true);
  const last = () => broker.of('x-sx-summary').at(-1);
  await until(() => existsSync(join(where.env.XDG_CONFIG_HOME!, 'sentropic', 'pane')));
  const h = host(-1, false, where.env.XDG_CONFIG_HOME);
  h.start('/work', true);
  await h.advance(10);
  h.setUsage(38);
  h.fire('classic.Stop', { session_id: SESSION });
  h.fire('session.measure', { context: { percent: 15 }, rateLimits: [], extra: 'PRIVATE' });
  await h.advance(10);
  expect(await readPane(where.env, SESSION, 4242, '777')).toMatchObject({ context: 38 });
  await until(() => last()?.contextUsed === 38);
  h.fire('classic.Stop', { session_id: SESSION, session_crons: [{ schedule: 'PRIVATE' }],
    background_tasks: [{ command: 'PRIVATE' }] });
  await until(() => last()?.activity === 'waiting_background');
  expect(last()?.loop).toBe('armed');
  expect(JSON.stringify(last())).not.toContain('PRIVATE');
  expect(JSON.stringify(last())).not.toContain(SESSION);
  h.fire('session.end', { sessionId: SESSION });
  await until(() => last()?.activity === 'idle' && last()?.contextUsed === undefined);
});

it('keeps session measures but ignores older turn facts even at a system turn boundary', () => {
  const latest = { type: 'system', subtype: 'turn_duration', timestamp: new Date(120001).toISOString() };
  const plugin = { mtimeMs: 120000, stop: 120000, tasks: 1, crons: 1, context: 28,
    quota: [{ kind: 'seven_day', used: 45, reset: 600000 }] };
  expect(pane({ latest, plugin, status: 'idle', now: 120001 })).toEqual({ activity: 'idle', contextUsed: 28, quota: plugin.quota, lastProgressAt: 120000 });
});

it('requires a first answer at startup and again after clear', async () => {
  const root = temporaryFolder();
  const env = { XDG_CONFIG_HOME: root };
  await preparePane(env);
  const h = host(-1, false, root);
  const read = () => readPane(env, SESSION, 4242, '777');
  h.setUsage(3);
  for (const reason of ['clear', 'exit']) {
    h.start('/work', true);
    h.fire('session.measure', {});
    await h.advance(1);
    expect((await read())?.context).toBeUndefined();
    h.fire('classic.Stop', { session_id: SESSION });
    h.fire('session.measure', { context: { percent: 15 } });
    await h.advance(1);
    expect((await read())?.context).toBe(3);
    h.fire('session.end', { sessionId: SESSION, reason });
    await h.advance(1);
    expect(await read()).toBeUndefined();
  }
});

it('reports an unsafe pane directory once and refuses its files', async () => {
  const env = { XDG_CONFIG_HOME: temporaryFolder() };
  await preparePane(env);
  const missing = { XDG_CONFIG_HOME: join(env.XDG_CONFIG_HOME, 'blocked') };
  writeFileSync(missing.XDG_CONFIG_HOME, '');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await preparePane(missing);
    expect(warn).toHaveBeenCalledTimes(1);
    chmodSync(join(env.XDG_CONFIG_HOME, 'sentropic', 'pane'), 0o755);
    await preparePane(env);
    expect(await readPane(env, SESSION, 4242, '777')).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('0700'));
  } finally { warn.mockRestore(); }
});

it('rejects a snapshot predating the process even if a legacy snapshot claims the same start', async () => {
  const env = { XDG_CONFIG_HOME: temporaryFolder() };
  await preparePane(env);
  const file = join(env.XDG_CONFIG_HOME, 'sentropic', 'pane', SESSION + '.json');
  writeFileSync(file, JSON.stringify({ id: SESSION, pid: 4242, procStart: '1', context: 7 }), { mode: 0o600 });
  expect((await readPane(env, SESSION, 4242, '1'))?.context).toBe(7);
  utimesSync(file, 1, 1);
  expect(await readPane(env, SESSION, 4242, '1')).toBeUndefined();
});

it('sweeps private leftovers of dead processes only', async () => {
  const { env, proc } = fakeClaude([]);
  await preparePane(env);
  const put = (id: string, pid: number, stale: boolean, ext = 'json', mode = 0o600) => {
    const file = join(env.HOME, '.config', 'sentropic', 'pane', id + '.' + ext);
    writeFileSync(file, JSON.stringify({ id, pid }), { mode });
    if (stale) utimesSync(file, 1, 1);
    return file;
  };
  const dead = put('dead-session', 5555, true);
  const reused = put('old-session', 4242, true, 'part');
  const live = put(SESSION, 4242, false);
  const unsafe = put('unsafe-file', 5555, true, 'json', 0o644);
  await sweepPane(env, proc);
  expect(existsSync(dead)).toBe(true);
  mkdirSync(join(proc, "self"));
  writeFileSync(join(proc, "self", "stat"), "readable");
  await sweepPane(env, proc);
  expect([dead, reused, live, unsafe].map(file => existsSync(file))).toEqual([false, true, true, true]);
});

it('keeps a live file after a clock step and reads the next event', async () => {
  const { env, proc } = fakeClaude([]);
  await preparePane(env);
  mkdirSync(join(proc, 'self'));
  writeFileSync(join(proc, 'self', 'stat'), 'readable');
  const h = host(-1, false, join(env.HOME, '.config'));
  h.start('/work', true);
  await h.advance(10);
  const file = join(env.HOME, '.config', 'sentropic', 'pane', SESSION + '.json');
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1e12);
  try {
    expect(await readPane(env, SESSION, 4242, '777')).toBeUndefined();
    await sweepPane(env, proc);
    expect(existsSync(file)).toBe(true);
    h.fire('classic.Stop', { session_id: SESSION });
    await h.advance(10);
    utimesSync(file, Date.now() / 1000, Date.now() / 1000);
    expect((await readPane(env, SESSION, 4242, '777'))?.stop).toBeDefined();
  } finally { now.mockRestore(); }
});
