import { existsSync, lstatSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { liveProof, sample, SESSION } from './fixtures.js';
import { host, piece } from './plugin-host.js';

const passed = { received: [true], unchanged: true };
const request = { prompt: 'prompt-1', agent: null, tool: 'Bash', input: { command: 'ls' } };
const tool = { kind: 'tool', index: 1 };

async function queueSentence(h: ReturnType<typeof host>, text: string) {
  h.ask();
  const info = h.engine.session.info;
  h.engine.session.info = async () => {
    h.withdraw(); // Remove the same-revision marker after admission, before publication.
    return info();
  };
  try { await h.run([piece(text), tool], undefined, 'end'); }
  finally { h.engine.session.info = info; }
}

it.each(['write', 'rename', 'busy parts'])('retries the sentence immediately under a text-only lease (%s)', async fault => {
  const h = host();
  await queueSentence(h, 'Check');
  h.ask();
  if (fault === 'busy parts') {
    // Both exclusive names of the first attempt are still in use.
    const id = crypto.randomUUID();
    writeFileSync(h.file('part'), 'busy');
    writeFileSync(h.file(id + '.part'), 'busy');
    vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(id);
  } else h.faults.add(fault);
  try {
    expect(h.permission()).toEqual(passed);
    expect(h.state()).toEqual(passed);
    await h.advance(0);
    expect(h.early).toEqual([]);
    expect(existsSync(h.file('ask'))).toBe(false);
    expect(existsSync(h.file('live'))).toBe(true);
    expect(h.read()).toEqual(sample('Check', { end: true }));
  } finally { vi.restoreAllMocks(); }
});

it('bounds a retry of an oversized sentence without publishing any of it', async () => {
  const h = host();
  await queueSentence(h, '🌱'.repeat(16_384));
  h.ask();
  const encode = vi.spyOn(TextEncoder.prototype, 'encode');
  try {
    h.permission();
    h.state();
    await h.advance(0);
    expect(encode.mock.calls.filter(([raw]) => raw?.includes('🌱'))).toHaveLength(2);
    expect(h.calls).not.toContain('write');
  } finally { encode.mockRestore(); }
});

it.each(['late lease', 'write', 'rename'])('publishes the sentence before the notice after a missed replay (%s)', async fault => {
  const h = host();
  await queueSentence(h, 'First');
  if (fault === 'late lease') {
    h.ask();
    // Disconnect after admitting the request, then reconnect for the retry.
    let checks = 0;
    h.beforeList(() => {
      if (++checks === 2) h.withdraw();
      if (checks === 4) h.ask(true);
    });
  } else {
    h.ask(true);
    h.faults.add(fault);
  }
  const order: string[] = [];
  h.afterRename(() => order.push(existsSync(h.file('ask')) ? 'ask' : 'live'));
  h.permission();
  h.state();
  await h.advance(0);
  expect(order).toEqual(['live', 'ask']);
  expect(h.read()).toEqual(sample('First', { end: true }));
  expect(h.read('ask').asks).toEqual([request]);
});

it('leaves a linked text file alone, sends the notice and recovers at the next refresh', async () => {
  const h = host();
  await queueSentence(h, 'Check');
  symlinkSync(h.file('want'), h.file('live'));
  h.ask(true);
  expect(h.permission()).toEqual(passed);
  expect(h.state()).toEqual(passed);
  await h.advance(0);
  expect(h.early).toEqual([]);
  expect(lstatSync(h.file('live')).isSymbolicLink()).toBe(true);
  expect(h.read('ask').asks).toEqual([request]);
  unlinkSync(h.file('live'));
  await h.advance(1000);
  expect(h.read()).toEqual(sample('Check', { end: true }));
});

it('repairs a stranded prefix before the first notice, without rewriting the sentence on each refresh', async () => {
  const h = host();
  h.ask(true);
  h.beforePiece(i => { if (i === 2) h.faults.add('rename'); });
  await h.run([piece('I will '), piece('check.'), tool], undefined, 'end');
  expect(h.read()).toEqual(sample('I will '));
  const seen: unknown[] = [];
  h.afterRename(() => { if (existsSync(h.file('ask'))) seen.push(h.read()); });
  h.state();
  await h.advance(0);
  h.permission();
  await h.advance(0);
  await h.advance(1000);
  expect(seen).toEqual(Array(2).fill(sample('I will check.', { end: true })));
  expect(h.calls.filter(call => call === 'rename')).toHaveLength(5);
});

it.each(['answered', 'abort', 'step', 'withdrawal'])('retires a stalled replay on %s', async why => {
  const h = host();
  await queueSentence(h, 'Before');
  h.ask();
  expect(h.permission()).toEqual(passed);
  await h.advance(0);
  h.withdraw();
  expect(h.state()).toEqual(passed);
  await h.advance(0);
  expect(h.calls).not.toContain('write');
  let release!: () => void;
  h.afterWrite(() => new Promise<void>(resolve => { release = resolve; }));
  h.ask(true);
  await h.advance(1000);
  h.afterWrite(() => {});
  try {
    expect(h.read('part')).toEqual(sample('Before', { end: true }));
    expect(existsSync(h.file('ask'))).toBe(false);
    if (why === 'answered') h.state('busy');
    if (why === 'abort') h.abort();
    if (why === 'step') await h.run([tool], undefined, 'end');
    if (why === 'withdrawal') h.detach();
  } finally { release(); }
  await h.advance(0);
  await h.advance(1000);
  expect(existsSync(h.file('part'))).toBe(false);
  expect(existsSync(h.file('live'))).toBe(false);
  expect(h.early).toEqual([]);
  if (why === 'withdrawal') expect(readdirSync(h.dir)).toEqual([]);
});

it.each(['busy', 'idle', 'abort', 'empty step'])('forgets the published sentence on %s before another wait', async why => {
  const h = host();
  h.ask(true);
  await h.run([piece('Finished'), tool], undefined, 'end');
  h.permission();
  h.state();
  await h.advance(0);
  expect(h.read()).toEqual(sample('Finished', { end: true }));
  if (why === 'abort') h.abort();
  else if (why === 'empty step') await h.run([], undefined, 'end');
  else h.state(why);
  await h.advance(0);
  expect(existsSync(h.file('live'))).toBe(false);
  h.state('busy');
  h.permission();
  h.state();
  await h.advance(1000);
  expect(h.read('ask').asks).toEqual([request]);
  expect(existsSync(h.file('live'))).toBe(false);
});

it('drops the finished file when the lease expires and restores it only under a valid new lease', async () => {
  const h = host();
  h.ask(true);
  await h.run([piece('Waiting'), tool], undefined, 'end');
  h.permission();
  h.state();
  await h.advance(0);
  expect(h.read().text).toBe('Waiting');
  const calls = h.calls.length;
  await h.advance(10_001);
  expect(readdirSync(h.dir)).toEqual([SESSION + '.lease', SESSION + '.want']);
  writeFileSync(h.file('want'), 'x');
  await h.advance(1000);
  expect(h.calls.slice(calls)).not.toContain('write');
  h.ask(true);
  await h.advance(1000);
  expect(h.read()).toEqual(sample('Waiting', { end: true }));
  expect(h.read('ask').asks).toEqual([request]);
});

it.each([{ agent_id: 'child' }, { prompt_id: 'other' }, { session_id: 'wrong-session' }])(
  'does not lend a finished step to a different request %j', async fields => {
    const h = host();
    await queueSentence(h, 'Main only');
    if ('agent_id' in fields) await h.run([piece('Private'), tool], 'child', 'end');
    h.ask();
    h.permission(fields);
    h.state();
    await h.advance(0);
    h.ask(true);
    await h.advance(1000);
    expect(existsSync(h.file('live'))).toBe(false);
    h.state('busy');
    h.withdraw();
    await queueSentence(h, 'Next');
    h.ask();
    h.permission();
    h.state();
    await h.advance(0);
    h.ask(true);
    await h.advance(1000);
    expect(h.read()).toEqual(sample('Next', { end: true }));
  });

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
  expect(readdirSync(h.dir)).toEqual([SESSION + '.lease', SESSION + '.want']);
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
  expect(readdirSync(h.dir)).toEqual([SESSION + '.lease', SESSION + '.want']);
});

it.each(['request', 'state'])('publishes once asked, with %s first, refreshes and removes on exit', async first => {
  const h = host();
  h.ask(true);
  (first === 'state' ? h.state : h.permission)();
  await h.advance(0);
  (first === 'state' ? h.permission : h.state)();
  await h.advance(0);
  const since = h.now();
  const current = () => ({ v: 1, source: 'claude-code', session: SESSION, ...liveProof(), since, at: h.now(), asks: [request] });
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

it('waits for a same-revision reader, respects the lease and never reuses a previous request', async () => {
  const h = host();
  h.ask();
  const since = h.now();
  h.permission();
  h.state();
  await h.advance(0);
  h.withdraw();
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
  h.afterRename(h.detach);
  h.state();
  h.permission();
  await h.advance(0);
  expect(h.calls).toContain('rename');
  expect(readdirSync(h.dir)).toEqual([]);
});
