import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { currentIdentity } from '../../src/workstation/local/h2a/runtime/handover/admission.js';

vi.mock('node:fs', async original => ({
  ...await original<typeof import('node:fs')>(),
  readFileSync: (await import('./fixtures/machine-id.mjs')).readWithMachineId,
}));

const admission = new URL('../../src/workstation/local/h2a/runtime/handover/admission.js', import.meta.url);
const machineIdSetup = `import { installMachineId } from ${JSON.stringify(new URL('./fixtures/machine-id.mjs', import.meta.url).href)}; installMachineId();`;
const runNode = promisify(execFile);

async function withOwner(respond: RequestListener, run: (endpoint: string, folder: string) => Promise<void>) {
  const folder = mkdtempSync(join(tmpdir(), 'awaited-timers-'));
  const owner = createServer(respond);
  try {
    await once(owner.listen(0, '127.0.0.1'), 'listening');
    await run(`http://127.0.0.1:${(owner.address() as AddressInfo).port}`, folder);
  } finally {
    const closed = new Promise<void>(resolve => owner.close(() => resolve()));
    owner.closeAllConnections();
    await closed;
    rmSync(folder, { recursive: true, force: true });
  }
}

function probeInChild(endpoint: string, folder: string, pingTimeoutMs: number) {
  const processIdentity = currentIdentity();
  return runNode(process.execPath, ['--input-type=module', '-e', `
    ${machineIdSetup}
    import { currentIdentity, probeOwnerHealth } from ${JSON.stringify(admission.href)};
    const marker = ${JSON.stringify({ endpoint, processIdentity, generation: 'fixture', startedAt: new Date(0).toISOString() })};
    probeOwnerHealth('marker.json', { value: marker }, { frame: currentIdentity() }, {
      pingAttempts: 2, pingBackoffMs: 100, pingTimeoutMs: ${pingTimeoutMs}
    }).then(result => console.log(result.status));
  `], { cwd: folder, env: { HOME: folder, TMPDIR: folder }, timeout: 4_000 });
}

it.skipIf(process.platform !== 'linux')('prints an unresponsive verdict after retrying a live owner that never replies', async () => {
  let requests = 0;
  await withOwner(() => { requests++; }, async (endpoint, folder) => {
    const { stdout, stderr } = await probeInChild(endpoint, folder, 300);
    expect(stderr).toBe('');
    expect({ stdout, requests }).toEqual({ stdout: 'unresponsive\n', requests: 2 });
  });
});

it('reaches the ping deadline when the fetch promise has no active handles', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'awaited-ping-'));
  try {
    const { stdout, stderr } = await runNode(process.execPath, ['--input-type=module', '-e', `
      ${machineIdSetup}
      import { centralMcpPing } from ${JSON.stringify(admission.href)};
      globalThis.fetch = (_url, { signal }) => new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      centralMcpPing('http://127.0.0.1:1', 30).then(result => console.log(result.kind));
    `], { cwd: folder, env: { HOME: folder, TMPDIR: folder }, timeout: 4_000 });
    expect(stderr).toBe('');
    expect(stdout).toBe('ambiguous\n');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'linux')('exits after a healthy reply without waiting for the ping deadline', async () => {
  await withOwner((_request, response) => {
    response.setHeader('Connection', 'close');
    response.end(JSON.stringify({ generation: 'fixture' }));
  }, async (endpoint, folder) => {
    const { stdout, stderr } = await probeInChild(endpoint, folder, 20_000);
    expect(stderr).toBe('');
    expect(stdout).toBe('healthy\n');
  });
});
