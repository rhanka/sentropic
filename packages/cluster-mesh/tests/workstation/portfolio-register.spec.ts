import { afterEach, expect, it, vi } from 'vitest';
import * as ports from '../../src/workstation/local/h2a/inject-ports.js';
import { readParents } from '../../src/workstation/portfolio/register.js';

afterEach(() => { vi.restoreAllMocks(); });
const early = '2026-01-01T00:00:00Z';
const late = '2026-01-02T00:00:00Z';

function register(state: string, entries: unknown[]) {
  vi.spyOn(ports, 'loadH2aRuntime').mockResolvedValue({ resolveRegistryPath: () => '/registry',
    readTempAuditRegistryAsync: async () => ({ state, entries }) });
  vi.spyOn(ports, 'readMcpDelegationAttestations').mockReturnValue({ known: true, values: [{ version: 1, origin: 'mcp:h2a_run',
    workerTmuxSession: 'worker', workerPid: 9, delegatorInstance: 'claude:Demo', delegatorTmuxSession: 'main', recordedAt: late }] });
  return readParents('/root', {});
}

it('takes the latest entry of each terminal, and the two proofs of a parent', async () => {
  const parents = await register('ok', [null, { delegationOrigin: 'cli:h2a-delegate', delegatorTmuxSession: 'no terminal' },
    { tmuxSession: 'reused', lastSeenAt: late },
    { tmuxSession: 'reused', delegationOrigin: 'cli:h2a-delegate', delegatorTmuxSession: 'tool', lastSeenAt: early },
    { tmuxSession: 'job', delegationOrigin: 'cli:h2a-delegate', delegatorTmuxSession: 'tool', lastSeenAt: late },
    { tmuxSession: 'claimed', delegatorTmuxSession: 'tool', lastSeenAt: late }]);
  expect([...parents]).toEqual([['job', 'tool'], ['worker', 'main']]);
});

it('refuses an unreadable register', async () => {
  await expect(register('corrupt', [])).rejects.toThrow('Unreadable register');
});
