import { existsSync, lstatSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { SESSION } from './fixtures.js';
import { host, piece } from './plugin-host.js';

const passed = { received: [true], unchanged: true };
const request = { prompt: 'prompt-1', agent: null, tool: 'Bash', input: { command: 'ls' } };

it('waits for an explicit notice request and clears the file on a downgrade to text only', async () => {
  const h = host();
  h.ask();
  h.permission();
  h.state();
  await h.advance(0);
  expect(h.calls).not.toContain('write');
  writeFileSync(h.file('want'), 'x');
  await h.advance(1000);
  expect(h.calls).not.toContain('write');
  h.ask(true);
  await h.advance(1000);
  expect(h.read('ask').asks).toEqual([request]);
  h.ask(false);
  await h.advance(1000);
  expect(existsSync(h.file('ask'))).toBe(false);
  expect(h.calls.filter(name => name === 'write')).toHaveLength(1);
});

it('checks the request for notices again between writing the part and publishing it', async () => {
  const h = host();
  h.ask(true);
  h.afterWrite(() => h.ask(false));
  h.permission();
  h.state();
  await h.advance(0);
  expect(h.calls).toContain('write');
  expect(h.calls).not.toContain('rename');
  expect(readdirSync(h.dir)).toEqual([SESSION + '.want']);
  await h.advance(1000);
  expect(h.calls.filter(call => call === 'write')).toHaveLength(1);
});

it('does not let the request file overtake a slow final text publication or hold the terminal', async () => {
  const h = host();
  h.ask(true);
  let release!: () => void;
  h.afterWrite(() => new Promise<void>(resolve => {
    release = resolve;
    h.afterWrite(() => {});
  }));
  await h.run([piece('First'), { kind: 'tool', index: 1 }], undefined, 'end');
  expect(h.permission()).toEqual(passed);
  expect(h.state()).toEqual(passed);
  await h.advance(0);
  expect(existsSync(h.file('ask'))).toBe(false);
  release();
  await h.advance(0);
  expect(h.read()).toMatchObject({ text: 'First', end: true });
  expect(h.read('ask').asks).toEqual([request]);
});

it('returns the exact dispatch before touching any field or API, even on every fault or a stalled disk', async () => {
  const trial = async (fail = -1, reject = false) => {
    const h = host(fail, reject);
    h.ask(true);
    const pending = new Promise<never>(() => {});
    expect(h.permission({}, pending)).toEqual(passed);
    expect(h.state()).toEqual(passed);
    await h.advance(0);
    expect(h.state('busy')).toEqual(passed);
    await h.advance(0);
    expect(h.early).toEqual([]);
    return h.calls;
  };
  const calls = await trial();
  expect(calls).toEqual(expect.arrayContaining(['tool_input', 'write', 'rename', 'timer', 'remove']));
  for (let i = 1; i <= calls.length; i++) {
    await trial(i);
    await trial(i, true);
  }
  const h = host();
  h.ask(true);
  let release!: () => void;
  h.afterWrite(() => new Promise<void>(resolve => { release = resolve; }));
  h.state();
  expect(h.permission()).toEqual(passed);
  await h.advance(0);
  expect(h.state('idle')).toEqual(passed);
  release();
  await h.advance(0);
  expect(h.calls).not.toContain('rename');
  expect(readdirSync(h.dir)).toEqual([SESSION + '.want']);
});

it.each(['request', 'state'])('publishes once asked, with %s first, refreshes and removes on exit', async first => {
  const h = host();
  h.ask(true);
  (first === 'state' ? h.state : h.permission)();
  await h.advance(0);
  (first === 'state' ? h.permission : h.state)();
  await h.advance(0);
  const since = h.now();
  const current = () => ({ v: 1, source: 'claude-code', session: SESSION, since, at: h.now(), asks: [request] });
  expect(h.read('ask')).toEqual(current());
  expect(lstatSync(h.file('ask')).mode & 0o777).toBe(0o600);
  expect(existsSync(h.file('part'))).toBe(false);
  await h.advance(999);
  expect(h.read('ask').at).toBe(since);
  await h.advance(1);
  expect(h.read('ask')).toEqual(current());
  h.permission({ agent_id: 'child', tool_input: { command: 'PRIVATE' } });
  await h.advance(0);
  expect(h.read('ask').asks).toHaveLength(2);
  expect(JSON.stringify(h.read('ask'))).not.toContain('PRIVATE');
  h.state('busy');
  await h.advance(0);
  expect(existsSync(h.file('ask'))).toBe(false);
  expect(h.timers).toHaveLength(0);
});

it('waits for a late reader, respects the lease and never reuses a previous request', async () => {
  const h = host();
  const since = h.now();
  h.permission();
  h.state();
  await h.advance(0);
  await h.advance(600_000);
  expect(h.calls).not.toContain('write');
  h.ask(true);
  await h.advance(1_000);
  expect(h.read('ask')).toMatchObject({ since, at: h.now(), asks: [request] });
  await h.advance(10_001);
  expect(existsSync(h.file('ask'))).toBe(false);
  h.state('busy');
  h.ask(true);
  h.state();
  await h.advance(1_000);
  expect(existsSync(h.file('ask'))).toBe(false);
  h.permission({ tool_name: 'Edit', tool_input: { file_path: 'a' } });
  await h.advance(0);
  expect(h.read('ask').asks).toEqual([{ ...request, tool: 'Edit', input: { file_path: 'a' } }]);
});

it('recovers a failed refresh timer and ignores a different session or an unrelated dialogue', async () => {
  const h = host();
  h.ask(true);
  h.permission({ session_id: 'wrong-session' });
  h.state();
  await h.advance(0);
  h.state('busy');
  h.permission();
  h.state('waiting', 'dialog open');
  await h.advance(0);
  expect(h.calls).not.toContain('write');
  h.faults.add('timer');
  h.permission();
  h.state('waiting', 'input needed');
  await h.advance(0);
  const since = h.now();
  await h.advance(1000);
  expect(h.read('ask')).toMatchObject({ since, at: h.now(), asks: [request] });
  h.state('idle');
  await h.advance(0);
  expect(h.timers).toHaveLength(0);
});

it('rejects a linked destination, an oversized request and a withdrawal during rename', async () => {
  const h = host();
  h.ask(true);
  symlinkSync(h.file('want'), h.file('ask'));
  h.state();
  h.permission();
  await h.advance(0);
  expect(h.calls).not.toContain('write');
  expect(lstatSync(h.file('ask')).isSymbolicLink()).toBe(true);
  unlinkSync(h.file('ask'));
  h.state('busy');
  h.permission({ tool_input: { command: '🌻'.repeat(16_384) } });
  h.state();
  await h.advance(0);
  expect(h.calls).not.toContain('write');
  h.state('busy');
  h.afterRename(() => unlinkSync(h.file('want')));
  h.state();
  h.permission();
  await h.advance(0);
  expect(h.calls).toContain('rename');
  expect(readdirSync(h.dir)).toEqual([]);
});
