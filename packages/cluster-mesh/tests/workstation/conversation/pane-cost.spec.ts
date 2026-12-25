import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { inboxDir, localStorePaths } from '../../../src/workstation/local/h2a/runtime/local-files/paths.js';
import { messages } from '../../../src/workstation/conversation/pane-messages.js';
import { SummaryPublisher, type SummaryTarget } from '../../../src/workstation/conversation/summary.js';
import { ConversationStream } from '../../../src/workstation/conversation/stream.js';
import * as files from '../../../src/workstation/conversation/transcript-file.js';
import { answer, fakeClaude, SESSION, temporaryFolder, thinking, toolResult, toolUse, user } from './fixtures.js';

const MiB = 1024 * 1024;

async function longTurns(count: number, size = 3) {
  const padding = 'x'.repeat(Math.floor(size * MiB / 47));
  const rows = [user('u', 'go'), answer('a', 'starting', null)];
  for (let i = 0; i < 47; i++) {
    const id = String(i);
    rows.push(thinking('t' + i, padding), toolUse('c' + i, id, {}), toolResult('r' + i, id, 'ok'));
  }
  rows.push(answer('last', 'Last sentence'), '{"type":"progress","data":{"type":"hook_progress"}}\n');
  const sessions = await Promise.all(Array.from({ length: count }, async (_, pid) => ({
    pid, sessionId: SESSION, procStart: '1', cwd: '/work', status: 'idle',
    transcript: await files.identifyFile(fakeClaude(rows).path),
  })));
  const targets: SummaryTarget[] = sessions.map(({ pid }) => ({
    pid, sid: 'demo' + pid, shareRevision: 'r', allowed: async () => true, handoff: async send => send(() => true),
  }));
  const publisher = new SummaryPublisher(async pid => sessions[pid]!, () => true, async () => true);
  // Charge all concurrent scans to one clock. A 100 ms budget buys 16 MiB.
  let bytes = 0;
  const readBack = files.readBack;
  const scan = vi.spyOn(files, 'readBack').mockImplementation((handle, end, take, ...args) =>
    readBack(handle, end, line => { bytes += line.bytes; return take(line); }, ...args));
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => bytes * 100 / (16 * MiB));
  onTestFinished(() => { clock.mockRestore(); scan.mockRestore(); publisher.stop(); });
  return { sessions, publisher, targets, scanned: () => bytes };
}

it('keeps all ten last lines on six polls of 3 MiB turns ending in a hook', async () => {
  const { publisher, targets, scanned } = await longTurns(10);
  const polls = [];
  for (let i = 0; i < 6; i++) {
    const before = scanned();
    await publisher.refresh(targets);
    polls.push(targets.map(({ sid }) => publisher.cache.get(sid)?.lastLine));
    expect.soft(scanned() - before).toBeLessThan(12 * MiB);
  }
  expect(polls).toEqual(Array(6).fill(Array(10).fill('Last sentence')));
});

it('opens the full 97-event conversation during a poll of the ten sessions', async () => {
  const { sessions, publisher, targets } = await longTurns(10);
  const sid = 'native:demo';
  const stream = new ConversationStream('share', sid, {
    now: Date.now, findSession: async () => sessions[0]!, onWithdrawn: vi.fn(),
  });
  onTestFinished(() => stream.close());
  const watch = { v: 1, t: 'x-sx-watch', s: 1, ch: 2, sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072 } as const;
  const kinds: unknown[] = [];
  let bytes = 0;
  expect(stream.attach({ ch: 2, sid, pid: 0, identity: 'share', allowed: () => true,
    handoff: async send => send(() => true), send(record) {
      const size = Buffer.byteLength(JSON.stringify(record));
      bytes += size;
      const seq = kinds.push(record.kind);
      queueMicrotask(() => stream.grant({ ...watch, s: seq + 1, receivedThroughSeq: seq, receivedThroughBytes: bytes,
        sendLimitSeq: seq + 8, sendLimitBytes: bytes + 131072 }));
      return size;
    },
  }, watch, false)).toBe(true);
  const poll = publisher.refresh(targets);
  await Promise.all([poll, stream.tick()]);
  expect(kinds.slice(1)).toEqual(['status', 'content_delta',
    ...Array(47).fill(['tool_call_start', 'tool_call_result']).flat(), 'content_delta']);
});

it('keeps the last line beyond the 8 MiB scan limit even with a trailing hook', async () => {
  const { publisher, targets } = await longTurns(1, 9);
  await publisher.refresh(targets);
  expect(publisher.cache.get('demo0')?.lastLine).toBe('Last sentence');
});

it('publishes peers independently and reuses unchanged readings for forty sessions', async () => {
  const root = temporaryFolder();
  const paths = localStorePaths(root);
  const dir = inboxDir(paths, 'demo0');
  mkdirSync(dir, { recursive: true });
  mkdirSync(paths.registry, { recursive: true });
  writeFileSync(paths.subagents, '');
  writeFileSync(paths.subagentAudit, '');
  for (let i = 0; i < 4000; i++) {
    writeFileSync(join(dir, i + '.json'), JSON.stringify({ protocol: 'sentropic.h2a', version: '0.1',
      id: String(i), type: 'event', actor: { instance: 'sender' }, body: {}, createdAt: new Date().toISOString() }));
  }
  const sessions = await Promise.all(Array.from({ length: 40 }, async (_, pid) => {
    const { path } = fakeClaude([user('a', 'hello')]);
    return { pid, sessionId: SESSION, procStart: '1', transcript: await files.identifyFile(path),
      status: 'idle', cwd: '/work', route: { client: 'demo' + pid, base: 'http://localhost' } };
  }));
  const get = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 404 }));
  const sent = new Map<string, number>();
  const publisher = new SummaryPublisher(async pid => sessions[pid]!, record => {
    if (record.sid === 'demo0') heavyCount = record.messages ?? 'unknown';
    if (!sent.has(String(record.sid))) sent.set(String(record.sid), performance.now());
    return true;
  }, async () => true);
  let scans = 0;
  let heavyCount: unknown = 'unknown';
  const targets: SummaryTarget[] = sessions.map(({ pid, route }) => ({
    pid, sid: route.client, shareRevision: 'r', native: { id: route.client, startedAt: 1 },
    allowed: async () => true, handoff: async send => send(() => true),
    waiting: async counter => {
      return counter.sample(root, route.client, (...args) => { scans++; return messages(...args); });
    },
  }));
  try {
    const start = performance.now();
    await publisher.refresh(targets);
    await publisher.refresh(targets);
    const warm = performance.now();
    await publisher.refresh(targets);
    await publisher.refresh(targets);
    console.info({ cold: warm - start, warm: performance.now() - warm, peer: sent.get('demo1')! - start,
      heavy: sent.get('demo0')! - start, published: sent.size, heavyCount, scans, requests: get.mock.calls.length });
    expect(sent.size).toBe(40);
    expect(sent.get('demo1')!).toBeLessThan(sent.get('demo0')!);
    expect(scans).toBe(40);
    expect(get).toHaveBeenCalledTimes(40);
  } finally { publisher.stop(); get.mockRestore(); }
});

it('keeps the published count including zero through three minutes of five-second events', async () => {
  const root = temporaryFolder();
  const paths = localStorePaths(root);
  const dir = inboxDir(paths, 'demo');
  mkdirSync(dir, { recursive: true });
  mkdirSync(paths.registry);
  writeFileSync(paths.subagents, '');
  writeFileSync(paths.subagentAudit, '');
  const { path } = fakeClaude([user('a', 'hello')]);
  const transcript = await files.identifyFile(path);
  const publisher = new SummaryPublisher(async pid => ({
    pid, sessionId: SESSION, procStart: '1', transcript, status: 'idle', cwd: '/work',
  }), () => true, async () => true);
  const scan = vi.fn(messages);
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  let allowed = true;
  const target: SummaryTarget = {
    sid: 'demo', pid: 123, shareRevision: 'r', allowed: async () => allowed,
    handoff: async send => send(() => true), waiting: counter => counter.sample(root, 'demo', scan),
  };
  try {
    for (let i = 0; i <= 36; i++) {
      now = i * 5000;
      if (i) writeFileSync(join(dir, i + '.json'), JSON.stringify({ protocol: 'sentropic.h2a', version: '0.1',
        id: String(i), type: 'event', actor: { instance: 'sender' }, body: {}, createdAt: new Date().toISOString() }));
      await publisher.refresh([target]);
      expect(publisher.cache.get('demo')?.messages).toBe(i - i % 6);
    }
    expect(scan).toHaveBeenCalledTimes(7);
    allowed = false;
    await publisher.refresh([target]);
    expect(publisher.cache.get("demo")?.messages).toBeUndefined();
    allowed = true;
    await publisher.refresh([target]);
    expect(scan).toHaveBeenCalledTimes(8);
  } finally { clock.mockRestore(); publisher.stop(); }
});
