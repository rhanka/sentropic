import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  const read = vi.fn(() => JSON.parse(readFileSync(path, 'utf8')));
  vi.spyOn(ports, 'loadH2aRuntime').mockResolvedValue({ resolveRegistryPath: () => path, readTempAuditRegistry: read });
  const attest = vi.spyOn(ports, 'readMcpDelegationAttestations').mockReturnValue({ known: true, values: [] });
  const queue = new JobQueue(root, {});
  const poll = async (pid = 123) =>
    (await queue.snapshot(new Map([['worker', [{ pid, status: 'running' }]]])))?.('demo', owner);
  return { save, poll, read, attest, sidecar: join(root, 'registry', 'mcp-delegations.jsonl') };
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
