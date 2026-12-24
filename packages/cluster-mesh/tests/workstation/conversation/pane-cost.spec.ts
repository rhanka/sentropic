import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { inboxDir, localStorePaths } from '../../../src/workstation/local/h2a/runtime/local-files/paths.js';
import { messages } from '../../../src/workstation/conversation/pane-messages.js';
import { SummaryPublisher, type SummaryTarget } from '../../../src/workstation/conversation/summary.js';
import { identifyFile } from '../../../src/workstation/conversation/transcript-file.js';
import { fakeClaude, SESSION, temporaryFolder, user } from './fixtures.js';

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
    return { pid, sessionId: SESSION, procStart: '1', transcript: await identifyFile(path),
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
  const transcript = await identifyFile(path);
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
