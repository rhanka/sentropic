import { pathToFileURL } from "node:url";
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as ports from '../../../src/workstation/local/h2a/inject-ports.js';
import { JobQueue } from '../../../src/workstation/conversation/pane-jobs.js';
import { shared, until } from './broker.js';
import { temporaryFolder } from './fixtures.js';

afterEach(() => { vi.restoreAllMocks(); });
const owner = 'claude:Demo';
const cli = { role: 'job', delegationOrigin: 'cli:h2a-delegate', delegatorInstance: owner,
  delegatorTmuxSession: 'demo', kind: 'local-native', jobState: 'pending', id: 'PRIVATE' };
const worker = { sessionClass: 'background', kind: 'local-native', id: 'w', tmuxSession: 'worker', pid: 123 };
const proof = { version: 1, origin: 'mcp:h2a_run', workerTmuxSession: 'worker', workerPid: 123,
  delegatorInstance: owner, delegatorTmuxSession: 'demo', recordedAt: new Date().toISOString() } as const;

function setup(root = temporaryFolder()) {
  const path = join(root, 'registry.json');
  mkdirSync(join(root, 'registry'), { recursive: true });
  const save = (entries: unknown[], unreadable: unknown[] = []) =>
    writeFileSync(path, JSON.stringify({ state: 'ok', entries, unreadable }));
  const decoder = join(root, 'decode.mjs');
  writeFileSync(decoder, `import { readFileSync } from 'node:fs';
    export const readTempAuditRegistry = path => JSON.parse(readFileSync(path, 'utf8'));`);
  const read = vi.fn(ports.registryWorker(pathToFileURL(decoder)));
  vi.spyOn(ports, 'loadH2aRuntime').mockResolvedValue({ resolveRegistryPath: () => path, readTempAuditRegistryAsync: read });
  const attest = vi.spyOn(ports, 'readMcpDelegationAttestations').mockReturnValue({ known: true, values: [] });
  let now = 0;
  const queue = new JobQueue(root, {}, () => now);
  const poll = async (pid = 123, advance = 10000) => {
    now += advance;
    return (await queue.snapshot(new Map([['worker', [{ pid, status: 'running' }]]])))?.('demo', owner);
  };
  return { path, save, poll, read, attest, sidecar: join(root, 'registry', 'mcp-delegations.jsonl') };
}

it('indexes exact parents and rejects incomplete or ambiguous evidence', async () => {
  const { save, poll, attest, sidecar } = setup();
  expect(await poll()).toBeUndefined();
  save([]);
  expect(await poll()).toEqual({ open: 0, attention: 0 });
  save([cli, { ...cli, id: 'f', jobState: 'failed' }, { ...cli, id: 'd', jobState: 'done' },
    { ...cli, id: 't', jobState: 'throttled', pid: 123, tmuxSession: 'worker' },
    { ...cli, id: 'other', delegatorTmuxSession: 'elsewhere' }]);
  expect(await poll()).toEqual({ open: 2, attention: 3 });
  expect(await poll(124)).toBeUndefined();
  for (const rows of [[cli, cli], [worker], [{ ...cli, jobState: 'PRIVATE' }], [{ ...cli, delegatorInstance: '' }]]) {
    save(rows);
    expect(await poll()).toBeUndefined();
  }
  save([], [{}]);
  expect(await poll()).toBeUndefined();
  save([worker]);
  attest.mockReturnValue({ known: true, values: [proof] });
  writeFileSync(sidecar, 'proof');
  expect(await poll()).toEqual({ open: 1, attention: 0 });
  expect(await poll(124)).toBeUndefined();
  attest.mockReturnValue({ known: true, values: [proof, proof] });
  writeFileSync(sidecar, 'two proofs');
  expect(await poll()).toBeUndefined();
});

it('reads a large unchanged registry once', async () => {
  const { save, poll, read, attest } = setup();
  save(Array.from({ length: 20000 }, (_, i) => ({ ...cli, id: String(i) })));
  const start = performance.now();
  expect(await poll()).toEqual({ open: 20000, attention: 20000 });
  const cold = performance.now() - start;
  const warm = performance.now();
  for (let i = 0; i < 1000; i++) await poll();
  console.info({ coldMs: cold, warm1000Ms: performance.now() - warm });
  expect(read).toHaveBeenCalledTimes(1);
  expect(attest).toHaveBeenCalledTimes(1);
});

it.each([true, false])('reads only behind sharing %s and clears lost evidence', async agreed => {
  const { root, presences, broker } = await shared(agreed);
  const { save, read } = setup(root);
  save([cli]);
  presences.push({ instance: owner, sessionId: 'main', state: 'running', heartbeatAt: new Date().toISOString(),
    launchContext: { nativePty: { session: 'demo' } } });
  const last = () => broker.of('x-sx-summary').at(-1);
  if (!agreed) {
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(read).not.toHaveBeenCalled();
    expect(last()).toBeUndefined();
    return;
  }
  await until(() => !!last()?.jobs);
  expect(last()?.jobs).toEqual({ open: 1, attention: 1 });
  expect(JSON.stringify(last())).not.toContain('PRIVATE');
  save([worker]);
  await until(() => last()?.jobs === undefined);
});

it('reuses an incomplete snapshot until either authority changes', async () => {
  const { save, poll, read } = setup();
  save([cli], [{}]);
  expect(await poll()).toBeUndefined();
  expect(await poll()).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
  save([cli]);
  expect(await poll()).toEqual({ open: 1, attention: 1 });
});

it('keeps a proven unrelated CLI owner separate even without live pane evidence', async () => {
  const { save, poll } = setup();
  const tmux = { ...cli, kind: 'local-tmux', jobState: 'running', tmuxSession: 'worker', pid: 123 };
  save([tmux]);
  expect(await poll()).toBeUndefined();
  save([{ ...tmux, delegatorInstance: 'other' }]);
  expect(await poll()).toEqual({ open: 0, attention: 0 });
});

it('invalidates changed inputs immediately but limits decoding to once in ten seconds', async () => {
  const { save, poll, read } = setup();
  save([cli]);
  expect(await poll()).toEqual({ open: 1, attention: 1 });
  save([]);
  expect(await poll(123, 9999)).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
  expect(await poll(123, 1)).toEqual({ open: 0, attention: 0 });
  save([{ id: 'future', kind: 'local-native', role: 'new' }]);
  expect(await poll()).toBeUndefined();
});

it('warns once without disclosing registry data and bounds a stalled port', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { save, poll, read, path } = setup();
  await poll();
  await poll();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(path);
  save([cli]);
  read.mockImplementationOnce(() => new Promise(() => {}));
  expect(await poll()).toBeUndefined();
  expect(warn).toHaveBeenCalledTimes(1);
});

it('rejects oversized authority before decoding and recovers after replacement', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { save, poll, read, path } = setup();
  save([]);
  truncateSync(path, 16777217);
  await poll();
  await poll();
  expect(read).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledTimes(1);
  save([{ id: 'human', kind: 'local-native', sessionClass: 'human' }]);
  expect(await poll()).toEqual({ open: 0, attention: 0 });
  save([{ id: 'legacy', kind: 'local-native', callbackTo: owner }]);
  expect(await poll()).toBeUndefined();
});

it('does not invoke the synchronous registry port on the publisher thread', async () => {
  const { path, save, poll } = setup();
  const sync = vi.fn();
  vi.spyOn(ports, 'loadH2aRuntime').mockResolvedValue({ resolveRegistryPath: () => path, readTempAuditRegistry: sync });
  save([]);
  expect(await poll()).toBeUndefined();
  expect(sync).not.toHaveBeenCalled();
});

it('runs the host decoder outside the publisher thread and stops it on abort', async () => {
  const root = temporaryFolder();
  const module = join(root, 'synthetic.mjs');
  writeFileSync(module, `
    import { isMainThread } from 'node:worker_threads';
    export function readTempAuditRegistry(path) {
      if (path === 'slow') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
      return { state: isMainThread ? 'wrong' : 'ok', entries: [], unreadable: [] };
    }
  `);
  const read = ports.registryWorker(pathToFileURL(module));
  expect((await read('normal', AbortSignal.timeout(1000))).state).toBe('ok');
  await expect(read('slow', AbortSignal.timeout(100))).rejects.toMatchObject({ name: 'TimeoutError' });
});
